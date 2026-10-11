import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { BLOCK_ORDER } from '../../public/scripts/extensions/multihog/constants.js';
import { getChatSetupItemScope, removeChatSetupCatalogEntries, syncChatSetupCatalogs, captureChatSetupRecord, setChatSetupItemEnabled, setChatSetupItemScope } from '../../public/scripts/extensions/multihog/src/state/chat-setup.js';
import { normalizeGmContent } from '../../public/scripts/extensions/multihog/src/state/sysprompt-content.js';
import { extractGameSystemWizardTemplate } from '../../public/scripts/extensions/multihog/src/features/game-system-wizard-preview.js';

function uniqueTag(base, isTaken) {
    if (isTaken(base)) throw new MultihogStateError('That section/module tag already exists. Choose an unused tag before approving.', 'GAME_SYSTEM_TAG_CONFLICT', 400);
    return base;
}

export function validateGameSystemAction(operation) {
    const keys = operation?.type === 'enabled' ? ['type', 'systemId', 'enabled']
        : operation?.type === 'scope' ? ['type', 'systemId', 'scope'] : ['type', 'systemId'];
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)
        || !['enabled', 'scope', 'delete'].includes(operation.type) || Object.keys(operation).some(key => !keys.includes(key))
        || typeof operation.systemId !== 'string' || !operation.systemId || operation.systemId.length > 160
        || (operation.type === 'enabled' && typeof operation.enabled !== 'boolean')
        || (operation.type === 'scope' && !['chat', 'global'].includes(operation.scope))) {
        throw new MultihogStateError('An immutable Game System ID and a bounded enabled, scope or delete operation are required.', 'INVALID_GAME_SYSTEM_ACTION', 400);
    }
}

/** Remove references only; never rewrite another campaign's unrelated configuration. */
export function removeGameSystemReferences(configuration, system) {
    const setup = configuration.setup;
    if (setup) {
        if (system.id) delete setup.gameSystemStates?.[system.id];
        if (system.syspromptLibraryId) delete setup.syspromptSnippetStates?.[system.syspromptLibraryId];
        if (system.customFieldTag) delete setup.customFieldStates?.[system.customFieldTag];
    }
    if (Array.isArray(configuration.syspromptSectionOrder) && system.syspromptLibraryId) {
        configuration.syspromptSectionOrder = configuration.syspromptSectionOrder.filter(key => key !== `lib:${system.syspromptLibraryId}`);
    }
    if (Array.isArray(configuration.blockOrder) && system.customFieldTag) {
        configuration.blockOrder = configuration.blockOrder.filter(tag => String(tag).toUpperCase() !== system.customFieldTag);
    }
}

export function applyGameSystemAction(settings, operation, { chatId = '' } = {}) {
    validateGameSystemAction(operation);
    const system = settings.gameSystems.find(item => item.id === operation.systemId);
    if (!system) throw new MultihogStateError('The reviewed Game System no longer exists.', 'GAME_SYSTEM_TARGET_NOT_FOUND', 404);
    if (!chatId && (getChatSetupItemScope(settings, 'gameSystem', system) !== 'global'
        || (operation.type === 'scope' && operation.scope === 'chat'))) {
        throw new MultihogStateError('A loaded campaign is required for a chat-bound Game System.', 'GAME_SYSTEM_CAMPAIGN_REQUIRED', 400);
    }
    if (operation.type === 'delete') {
        removeChatSetupCatalogEntries(settings, { gameSystemIds: [system.id],
            syspromptIds: system.syspromptLibraryId ? [system.syspromptLibraryId] : [],
            customFieldTags: system.customFieldTag ? [system.customFieldTag] : [] });
        settings.gameSystems = settings.gameSystems.filter(item => item.id !== system.id);
        settings.customSyspromptLibrary = settings.customSyspromptLibrary.filter(item => item.id !== system.syspromptLibraryId);
        settings.customFields = settings.customFields.filter(item => item.tag.toUpperCase() !== system.customFieldTag);
        removeGameSystemReferences(settings, system);
    } else if (operation.type === 'enabled') {
        setChatSetupItemEnabled(settings, 'gameSystem', system, operation.enabled);
    } else {
        setChatSetupItemScope(settings, 'gameSystem', system, operation.scope);
    }
    syncChatSetupCatalogs(settings);
    captureChatSetupRecord(settings);
    return operation.type === 'delete' ? structuredClone(system) : null;
}

export function validateGameSystemDraft(draft) {
    const allowed = ['name', 'icon', 'includeGm', 'gmTag', 'gmContent', 'includeTracker', 'trackerTag', 'trackerLabel', 'trackerIcon', 'trackerContent',
        'driverTime', 'driverGmAnnotation', 'driverStatedFact', 'effectOwner', 'saveMode', 'description'];
    const fail = () => { throw new MultihogStateError('A bounded reviewed Game System draft with matching tags and enabled drivers is required.', 'INVALID_GAME_SYSTEM_DRAFT', 400); };
    if (!draft || typeof draft !== 'object' || Array.isArray(draft) || Object.keys(draft).some(key => !allowed.includes(key))) fail();
    for (const key of ['includeGm', 'includeTracker', 'driverTime', 'driverGmAnnotation', 'driverStatedFact']) if (typeof draft[key] !== 'boolean') fail();
    for (const [key, limit] of Object.entries({ name: 160, icon: 64, gmTag: 64, gmContent: 32000, trackerTag: 64,
        trackerLabel: 160, trackerIcon: 64, trackerContent: 32000, description: 8000 })) {
        if (typeof draft[key] !== 'string' || draft[key].length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(draft[key])) fail();
    }
    if (!draft.name.trim() || !['apply', 'disabled'].includes(draft.saveMode) || !['gm', 'tracker'].includes(draft.effectOwner)
        || (!draft.includeGm && !draft.includeTracker) || (draft.includeGm && (!/^[a-z][a-z0-9_]{0,63}$/.test(draft.gmTag) || !draft.gmContent.trim()))
        || (draft.includeTracker && (!/^[A-Z][A-Z0-9_]{0,63}$/.test(draft.trackerTag) || !draft.trackerContent.trim()
            || !extractGameSystemWizardTemplate(draft.trackerContent, draft.trackerTag) || !(draft.driverTime || draft.driverGmAnnotation || draft.driverStatedFact)))) fail();
}

export function applyGameSystemDraft(settings, result, existingSystemId = null, { scope = 'chat' } = {}) {
    validateGameSystemDraft(result);
    if (!settings.customSyspromptLibrary) settings.customSyspromptLibrary = [];
    if (!settings.customFields) settings.customFields = [];
    if (!settings.gameSystems) settings.gameSystems = [];

    const enabled = result.saveMode === 'apply';
    const existing = existingSystemId ? settings.gameSystems.find(g => g.id === existingSystemId) : null;
    if (existingSystemId && !existing) throw new MultihogStateError('The reviewed Game System no longer exists.', 'GAME_SYSTEM_TARGET_NOT_FOUND', 404);
    const bundleScope = getChatSetupItemScope(settings, 'gameSystem', existing || { scope });

    // ── GM section half ──
    let syspromptLibraryId = existing?.syspromptLibraryId || null;
    if (result.includeGm) {
        const wrapped = normalizeGmContent(result.gmTag, result.gmContent);
        let libItem = syspromptLibraryId ? settings.customSyspromptLibrary.find(p => p.id === syspromptLibraryId) : null;
        if (libItem) {
            uniqueTag(result.gmTag, tag => settings.customSyspromptLibrary.some(item => item.id !== libItem.id && item.tag === tag));
            libItem.tag = result.gmTag;
            libItem.content = wrapped;
            libItem.description = `Game System: ${result.name}`;
            libItem.enabled = enabled;
            libItem._chatSetupMember = true;
        } else {
            const isTaken = (tag) => settings.customSyspromptLibrary.some(p => p.tag === tag);
            const finalTag = uniqueTag(result.gmTag, isTaken);
            libItem = {
                id: crypto.randomUUID(),
                tag: finalTag,
                content: normalizeGmContent(finalTag, result.gmContent),
                enabled,
                icon: 'fa-hat-wizard',
                description: `Game System: ${result.name}`,
                origin: 'wizard',
                scope: bundleScope,
            };
            settings.customSyspromptLibrary.push(libItem);
            syspromptLibraryId = libItem.id;
        }
    } else if (syspromptLibraryId) {
        // User unchecked the GM half during edit — drop the linked library entry.
        settings.customSyspromptLibrary = settings.customSyspromptLibrary.filter(p => p.id !== syspromptLibraryId);
        removeChatSetupCatalogEntries(settings, { syspromptIds: [syspromptLibraryId] });
        syspromptLibraryId = null;
    }

    // ── Tracker module half ──
    let customFieldTag = existing?.customFieldTag || null;
    if (result.includeTracker) {
        let field = customFieldTag ? settings.customFields.find(f => f.tag.toUpperCase() === customFieldTag) : null;
        if (field) {
            if (field.tag.toUpperCase() !== result.trackerTag) throw new MultihogStateError('Renaming an existing module requires a separate explicit operation.', 'GAME_SYSTEM_TAG_CONFLICT', 400);
            field.label = result.trackerLabel;
            field.icon = result.trackerIcon;
            field.prompt = result.trackerContent;
            field.template = extractGameSystemWizardTemplate(result.trackerContent, result.trackerTag);
            field.enabled = enabled;
            field.origin = 'wizard';
            field._chatSetupMember = true;
        } else {
            const isTaken = (tag) => settings.customFields.some(f => f.tag.toUpperCase() === tag) ||
                BLOCK_ORDER.includes(tag);
            const finalTag = uniqueTag(result.trackerTag, isTaken);
            field = {
                id: crypto.randomUUID(),
                tag: finalTag,
                label: result.trackerLabel,
                icon: result.trackerIcon,
                prompt: result.trackerContent,
                template: extractGameSystemWizardTemplate(result.trackerContent, result.trackerTag),
                enabled,
                origin: 'wizard',
                scope: bundleScope,
            };
            settings.customFields.push(field);
            customFieldTag = finalTag;
        }
        // The rendering refresh must not be the authority that first adds this slot.
        settings.blockOrder ??= [...BLOCK_ORDER];
        if (!settings.blockOrder.includes(customFieldTag)) settings.blockOrder.push(customFieldTag);
    } else if (customFieldTag) {
        // User unchecked the tracker half during edit — drop the linked field + its blockOrder slot.
        settings.customFields = settings.customFields.filter(f => f.tag.toUpperCase() !== customFieldTag);
        if (settings.blockOrder) settings.blockOrder = settings.blockOrder.filter(t => t.toUpperCase() !== customFieldTag);
        removeChatSetupCatalogEntries(settings, { customFieldTags: [customFieldTag] });
        customFieldTag = null;
    }

    // ── Bundle record ──
    if (existing) {
        existing.name = result.name;
        existing.icon = result.icon;
        existing.enabled = enabled;
        existing._chatSetupMember = true;
        existing.needsTracker = result.includeTracker;
        existing.driverTime = result.driverTime;
        existing.driverGmAnnotation = result.driverGmAnnotation;
        existing.driverStatedFact = result.driverStatedFact;
        existing.effectOwner = result.effectOwner;
        existing.syspromptLibraryId = syspromptLibraryId;
        existing.customFieldTag = customFieldTag;
        existing.description = result.description || existing.description || '';
    } else {
        settings.gameSystems.push({
            id: crypto.randomUUID(),
            name: result.name,
            icon: result.icon,
            enabled,
            scope: bundleScope,
            needsTracker: result.includeTracker,
            driverTime: result.driverTime,
            driverGmAnnotation: result.driverGmAnnotation,
            driverStatedFact: result.driverStatedFact,
            effectOwner: result.effectOwner,
            syspromptLibraryId,
            customFieldTag,
            description: result.description || '',
            createdAt: Date.now(),
        });
    }

    const bundle = existing || settings.gameSystems.at(-1);
    setChatSetupItemEnabled(settings, 'gameSystem', bundle, enabled);
    syncChatSetupCatalogs(settings);
    captureChatSetupRecord(settings);
    return settings;
}
