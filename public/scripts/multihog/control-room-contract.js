/** Pure Control Room draft reducer. No host settings, DOM or runtime bridge. */
import { extractTopLevelSections } from './prompt-sections.js';
import { normalizeGmContent } from '../extensions/multihog/src/state/sysprompt-content.js';
import { findActiveUnlockedBaseOverride, setLocationMappingEnabled, LOCATION_MAPPING_SECTION_TAG } from '../extensions/multihog/src/state/section-enabled.js';
import { removeChatSetupCatalogEntries, setChatSetupItemEnabled, setChatSetupItemScope, syncChatSetupCatalogs, captureChatSetupRecord } from '../extensions/multihog/src/state/chat-setup.js';
import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';

const factoryOptions = buildDefaultSettings().syspromptModules;
export const KNOWN_TOGGLE_DEFAULTS = Object.freeze(Object.fromEntries(['loot', 'random_events', 'resting', 'party_bench', 'quests',
    'CYOA_mode', 'dungeon_reality_and_hidden_mapping'].map(key => [key, factoryOptions[key]])));
export const QUEST_POLICY_DEFAULTS = Object.freeze(Object.fromEntries(['questsDeadlines', 'questsFrustration', 'questsShowArchive']
    .map(key => [key, factoryOptions[key]])));
export const CONTROL_ROOM_GLOBAL_FIELDS = Object.freeze(['customSyspromptLibrary', 'customFields', 'gameSystems',
    'trackerModuleDatabase', 'syspromptSnippetDatabase', 'gameSystemDatabase', 'customSysprompt']);
export const CONTROL_ROOM_CAMPAIGN_FIELDS = Object.freeze(['setup', 'blockOrder', 'syspromptSectionOrder', 'syspromptModules', 'npcRelationshipBars', 'modules']);
const fail = message => { throw Object.assign(new Error(message), { code: 'INVALID_CONTROL_ROOM_OPERATION', status: 400 }); };
const string = (value, limit = 160) => typeof value === 'string' && value.length <= limit && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value);
const specs = {
    'main-mode': ['enabled'], order: ['keys'], 'section-enabled': ['key', 'enabled'], 'quest-policy': ['key', 'enabled'], 'section-scope': ['id', 'scope'],
    create: ['id', 'tag', 'content', 'description', 'enabled', 'scope', 'icon'], edit: ['id', 'tag', 'content', 'description'],
    delete: ['id'], unlock: ['id', 'tag'], relock: ['tag'], reset: [], 'bundle-delete': ['id'],
};
export function validateControlRoomOperations(operations) {
    if (!Array.isArray(operations) || !operations.length || operations.length > 500
        || new TextEncoder().encode(JSON.stringify(operations)).length > 2 * 1024 * 1024) fail('A bounded list of Control Room operations is required.');
    for (const operation of operations) {
        if (!operation || typeof operation !== 'object' || Array.isArray(operation) || !Object.hasOwn(specs, operation.type)
            || Object.keys(operation).some(key => key !== 'type' && !specs[operation.type].includes(key))
            || specs[operation.type].some(key => !Object.hasOwn(operation, key))) fail('Unknown or incomplete Control Room operation.');
        if ('enabled' in operation && typeof operation.enabled !== 'boolean') fail('Enabled must be boolean.');
        if ('id' in operation && (!string(operation.id) || !operation.id.trim())) fail('An immutable section or bundle ID is required.');
        if (['create', 'unlock'].includes(operation.type) && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(operation.id)) fail('New sections require a UUID.');
        if ('tag' in operation && (!string(operation.tag, 64) || !operation.tag.trim())) fail('A bounded section tag is required.');
        if ('content' in operation && (!string(operation.content, 64000) || !operation.content.trim())) fail('Section content is required.');
        if ('description' in operation && !string(operation.description, 8000)) fail('Description is too large.');
        if ('icon' in operation && !['fa-pen-to-square', 'fa-wand-magic-sparkles'].includes(operation.icon)) fail('Unknown section icon.');
        if ('scope' in operation && !['chat', 'global'].includes(operation.scope)) fail('Unknown section scope.');
        if ('key' in operation && (operation.type === 'quest-policy' ? !Object.hasOwn(QUEST_POLICY_DEFAULTS, operation.key)
            : !string(operation.key) || !/^(base|lib):/.test(operation.key))) fail('A typed section or quest-policy key is required.');
        if ('keys' in operation && (!Array.isArray(operation.keys) || operation.keys.length > 1000
            || new Set(operation.keys).size !== operation.keys.length || operation.keys.some(key => !string(key) || !/^(base|lib):/.test(key)))) fail('Section order must contain unique typed keys.');
    }
}

function remove(settings, item) {
    removeChatSetupCatalogEntries(settings, { syspromptIds: [item.id] });
    settings.syspromptSectionOrder = (settings.syspromptSectionOrder || []).filter(key => key !== `lib:${item.id}`);
    return { id: '', syspromptLibraryId: item.id, customFieldTag: null };
}

/** Apply only to a private draft or inside an immediate authoritative transaction. */
export function applyControlRoomOperations(settings, operations, { raw, chatId = '' }) {
    validateControlRoomOperations(operations);
    const base = new Map(extractTopLevelSections(raw).map(section => [section.tag, section.content]));
    const removed = [];
    const item = id => settings.customSyspromptLibrary.find(entry => entry.id === id) || fail('The selected section no longer exists.');
    const owner = id => settings.gameSystems.find(entry => entry.syspromptLibraryId === id);
    const requireBase = tag => { if (!base.has(tag)) fail('Unknown built-in section.'); };
    const validateTag = (tag, id) => {
        if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(tag) || base.has(tag)
            || settings.customSyspromptLibrary.some(entry => entry.id !== id && entry.tag === tag)) fail('Choose a unique custom section tag.');
    };
    for (const operation of operations) {
        const { type } = operation;
        if (!chatId && !['main-mode', 'create', 'edit', 'section-scope', 'delete', 'bundle-delete'].includes(type)) fail('This operation requires a loaded campaign.');
        if (type === 'main-mode') settings.customSysprompt = operation.enabled;
        else if (type === 'order') {
            for (const key of operation.keys) {
                if (key.startsWith('base:')) requireBase(key.slice(5)); else item(key.slice(4));
            }
            settings.syspromptSectionOrder = [...operation.keys];
        } else if (type === 'quest-policy') {
            settings.syspromptModules ||= {};
            if (operation.key === 'questsFrustration' && operation.enabled && settings.syspromptModules.questsDeadlines !== true) fail('Enable quest deadlines before frustration tracking.');
            settings.syspromptModules[operation.key] = operation.enabled;
            if (operation.key === 'questsDeadlines' && !operation.enabled) settings.syspromptModules.questsFrustration = false;
        } else if (type === 'section-enabled') {
            if (operation.key.startsWith('lib:')) setChatSetupItemEnabled(settings, 'syspromptSnippet', item(operation.key.slice(4)), operation.enabled);
            else {
                const tag = operation.key.slice(5); if (tag !== 'party_bench') requireBase(tag);
                if (tag === LOCATION_MAPPING_SECTION_TAG) setLocationMappingEnabled(operation.enabled, settings);
                else if (tag === 'relationship_tracking') settings.npcRelationshipBars = operation.enabled;
                else { settings.syspromptModules ||= {}; settings.syspromptModules[tag] = operation.enabled; }
                if (Object.hasOwn(KNOWN_TOGGLE_DEFAULTS, tag)) {
                    const override = findActiveUnlockedBaseOverride(settings.customSyspromptLibrary, tag);
                    if (override) setChatSetupItemEnabled(settings, 'syspromptSnippet', override, operation.enabled);
                }
                if (tag === 'party_bench') {
                    settings.modules ||= {}; settings.modules['benched party'] = operation.enabled;
                    if (operation.enabled) settings.modules.party = true;
                }
            }
        } else if (type === 'section-scope') {
            if (owner(operation.id)) fail('A linked section inherits its bundle scope.');
            if (!chatId && operation.scope !== 'global') fail('Chat-bound scope requires a campaign.');
            setChatSetupItemScope(settings, 'syspromptSnippet', item(operation.id), operation.scope);
        } else if (type === 'create') {
            validateTag(operation.tag);
            if (settings.customSyspromptLibrary.some(entry => entry.id === operation.id)) fail('This section UUID already exists.');
            if (!chatId && operation.scope !== 'global') fail('Chat-bound scope requires a campaign.');
            settings.customSyspromptLibrary.push({ id: operation.id, tag: operation.tag,
                content: normalizeGmContent(operation.tag, operation.content), description: operation.description,
                enabled: operation.enabled, scope: operation.scope, icon: operation.icon });
        } else if (type === 'edit') {
            const target = item(operation.id);
            if (owner(target.id)) fail('Edit linked sections through the Game System Wizard.');
            if (target.origin === 'unlocked_base') { if (operation.tag !== target.tag) fail('An unlocked section retains its built-in tag.'); }
            else validateTag(operation.tag, target.id);
            target.tag = operation.tag; target.content = normalizeGmContent(operation.tag, operation.content); target.description = operation.description;
        } else if (type === 'delete') {
            const target = item(operation.id);
            if (owner(target.id) || target.origin === 'unlocked_base') fail('Use the bundle delete or built-in re-lock operation.');
            removed.push(remove(settings, target));
        } else if (type === 'unlock') {
            requireBase(operation.tag);
            if (findActiveUnlockedBaseOverride(settings.customSyspromptLibrary, operation.tag)) fail('This section is already unlocked.');
            if (settings.customSyspromptLibrary.some(entry => entry.id === operation.id)) fail('This section UUID already exists.');
            settings.customSyspromptLibrary.push({ id: operation.id, tag: operation.tag, content: normalizeGmContent(operation.tag, base.get(operation.tag)),
                enabled: true, scope: 'chat', origin: 'unlocked_base', baseTag: operation.tag, icon: 'fa-lock-open', description: `Unlocked override of <${operation.tag}>` });
            settings.syspromptModules ||= {}; settings.syspromptModules[operation.tag] = false;
        } else if (type === 'relock') {
            requireBase(operation.tag);
            const target = findActiveUnlockedBaseOverride(settings.customSyspromptLibrary, operation.tag);
            if (!target) fail('This section is not unlocked.');
            removed.push(remove(settings, target)); settings.syspromptModules ||= {};
            if (Object.hasOwn(KNOWN_TOGGLE_DEFAULTS, operation.tag)) settings.syspromptModules[operation.tag] = KNOWN_TOGGLE_DEFAULTS[operation.tag];
            else delete settings.syspromptModules[operation.tag];
        } else if (type === 'reset') {
            for (const target of [...settings.customSyspromptLibrary]) {
                if (target.origin !== 'wizard' && target.origin !== 'unlocked_base' && !owner(target.id)) removed.push(remove(settings, target));
            }
            settings.syspromptSectionOrder = [];
        } else if (type === 'bundle-delete') {
            const target = settings.gameSystems.find(entry => entry.id === operation.id) || fail('The selected bundle no longer exists.');
            if (!chatId && target.scope !== 'global') fail('Chat-bound bundles require a campaign.');
            removed.push({ ...target });
            removeChatSetupCatalogEntries(settings, { gameSystemIds: [target.id], syspromptIds: target.syspromptLibraryId ? [target.syspromptLibraryId] : [],
                customFieldTags: target.customFieldTag ? [target.customFieldTag] : [] });
            settings.syspromptSectionOrder = (settings.syspromptSectionOrder || []).filter(key => key !== `lib:${target.syspromptLibraryId}`);
            settings.blockOrder = (settings.blockOrder || []).filter(tag => tag !== target.customFieldTag);
        }
    }
    syncChatSetupCatalogs(settings); captureChatSetupRecord(settings);
    return removed;
}
