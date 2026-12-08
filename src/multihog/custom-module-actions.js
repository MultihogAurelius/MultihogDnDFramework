import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { BLOCK_ORDER } from '../../public/scripts/extensions/multihog/constants.js';
import { captureChatSetupRecord, removeChatSetupCatalogEntries, setChatSetupItemEnabled,
    setChatSetupItemScope, syncChatSetupCatalogs } from '../../public/scripts/extensions/multihog/src/state/chat-setup.js';

const fail = message => { throw new MultihogStateError(message, 'INVALID_CUSTOM_MODULE_OPERATION', 400); };
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const fields = { tag: 64, label: 160, icon: 64, prompt: 32000, template: 16000 };
const specs = { create: ['field', 'scope', 'enabled'], edit: ['moduleId', 'field', 'pageSize'],
    delete: ['moduleId'], enabled: ['moduleId', 'enabled'], scope: ['moduleId', 'scope'] };

export function validateCustomModuleOperations(operations) {
    if (!Array.isArray(operations) || !operations.length || operations.length > 1000
        || Buffer.byteLength(JSON.stringify(operations)) > 2 * 1024 * 1024) fail('A bounded module operation list is required.');
    for (const op of operations) {
        if (!op || typeof op !== 'object' || Array.isArray(op) || !Object.hasOwn(specs, op.type)
            || Object.keys(op).some(key => key !== 'type' && !specs[op.type].includes(key))
            || specs[op.type].some(key => !Object.hasOwn(op, key))) fail('Unknown or incomplete module operation.');
        if ('moduleId' in op && !uuid(op.moduleId)) fail('An immutable module UUID is required.');
        if ('enabled' in op && typeof op.enabled !== 'boolean') fail('Module activation must be boolean.');
        if ('scope' in op && !['chat', 'global'].includes(op.scope)) fail('Unknown module scope.');
        if ('pageSize' in op && (!Number.isSafeInteger(op.pageSize) || op.pageSize < 1 || op.pageSize > 99)) fail('Page size must be 1–99.');
        if ('field' in op) {
            if (!op.field || typeof op.field !== 'object' || Array.isArray(op.field)
                || Object.keys(op.field).some(key => !Object.hasOwn(fields, key))
                || Object.entries(fields).some(([key, max]) => typeof op.field[key] !== 'string'
                    || op.field[key].length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(op.field[key]))
                || !/^[A-Z][A-Z0-9_]{0,63}$/.test(op.field.tag) || !op.field.label.trim() || !op.field.icon.trim()) fail('A bounded module definition is required.');
        }
    }
}

/** Remove only explicitly inspected module blocks; unrelated bytes remain unchanged. */
export function removeCustomModuleMemoBlocks(memo, tags) {
    let result = memo;
    for (const tag of tags) {
        if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(tag)) fail('The inspected module tag is invalid.');
        const opens = [...result.matchAll(new RegExp(`\\[${tag}\\]`, 'gi'))].length;
        const closes = [...result.matchAll(new RegExp(`\\[/${tag}\\]`, 'gi'))].length;
        let removed = 0;
        const next = result.replace(new RegExp(`\\[${tag}\\][\\s\\S]*?\\[/${tag}\\]`, 'gi'), () => { removed++; return ''; });
        if (opens !== removed || closes !== removed) throw new MultihogStateError('Repair the malformed custom module block before clearing its data.', 'INVALID_MEMO_STRUCTURE', 422);
        result = next;
    }
    return result;
}

/** Rename/delete references in a private campaign configuration, never a browser snapshot. */
export function remapCustomModuleReferences(config, changes) {
    for (const { oldTag, newTag } of changes) {
        const states = config.setup?.customFieldStates;
        if (states && Object.hasOwn(states, oldTag)) {
            if (newTag) states[newTag] = states[oldTag];
            delete states[oldTag];
        }
        if (Array.isArray(config.blockOrder)) config.blockOrder = config.blockOrder.flatMap(tag =>
            String(tag).toUpperCase() === oldTag ? (newTag ? [newTag] : []) : [tag]);
        if (config.modulePageSizes && Object.hasOwn(config.modulePageSizes, oldTag)) {
            if (newTag) config.modulePageSizes[newTag] = config.modulePageSizes[oldTag];
            delete config.modulePageSizes[oldTag];
        }
    }
}

/** Caller owns the recovery transaction; IDs are allocated once inside its receipt. */
export function applyCustomModuleOperations(settings, operations, chatId) {
    validateCustomModuleOperations(operations);
    const changes = [], affectedModuleIds = [], created = [];
    const uniqueTag = (tag, id) => {
        if (BLOCK_ORDER.includes(tag) || settings.customFields.some(row => row.id !== id && row.tag === tag)) fail('Choose an unused module tag.');
    };
    for (const op of operations) {
        let target = op.type === 'create' ? null : settings.customFields.find(row => row.id === op.moduleId);
        if (op.type !== 'create' && !target) throw new MultihogStateError('The inspected module no longer exists.', 'CUSTOM_MODULE_NOT_FOUND', 404);
        const owner = target && settings.gameSystems.find(row => row.customFieldTag === target.tag);
        if (owner && ['enabled', 'scope'].includes(op.type)) fail('Change activation or scope through the owning Game System.');
        if (!chatId && (op.type === 'create' ? op.scope !== 'global' : target.scope !== 'global')) fail('This module requires a loaded campaign.');
        if (op.type === 'create') {
            uniqueTag(op.field.tag);
            target = { ...op.field, id: crypto.randomUUID(), enabled: op.enabled, scope: op.scope };
            settings.customFields.push(target);
            setChatSetupItemEnabled(settings, 'customField', target, op.enabled);
            if (chatId) {
                settings.blockOrder ||= [];
                if (!settings.blockOrder.includes(target.tag)) settings.blockOrder.push(target.tag);
            }
            created.push({ id: target.id, tag: target.tag });
        } else if (op.type === 'edit') {
            uniqueTag(op.field.tag, target.id);
            const oldTag = target.tag;
            Object.assign(target, op.field);
            if (oldTag !== target.tag) {
                const change = { oldTag, newTag: target.tag }; changes.push(change);
                // Remove only the obsolete catalog row; the UUID-owned live row already has its new tag.
                remapCustomModuleReferences(settings, [change]);
                removeChatSetupCatalogEntries(settings, { customFieldTags: [oldTag] });
                for (const group of settings.displayGroups || []) if (Array.isArray(group.members)) {
                    group.members = group.members.map(tag => String(tag).toUpperCase() === oldTag ? target.tag : tag);
                }
                if (settings.categoryRenderOptions && Object.hasOwn(settings.categoryRenderOptions, oldTag)) {
                    settings.categoryRenderOptions[target.tag] = settings.categoryRenderOptions[oldTag];
                    delete settings.categoryRenderOptions[oldTag];
                }
                for (const system of settings.gameSystems) if (system.customFieldTag === oldTag) system.customFieldTag = target.tag;
            }
            if (chatId) { settings.modulePageSizes ||= {}; settings.modulePageSizes[target.tag] = op.pageSize; }
        } else if (op.type === 'delete') {
            changes.push({ oldTag: target.tag, newTag: null });
            removeChatSetupCatalogEntries(settings, { customFieldTags: [target.tag] });
            remapCustomModuleReferences(settings, [changes.at(-1)]);
            for (const system of settings.gameSystems) if (system.customFieldTag === target.tag) {
                system.customFieldTag = null; system.needsTracker = false;
            }
            for (const group of settings.displayGroups || []) if (Array.isArray(group.members)) {
                group.members = group.members.filter(tag => String(tag).toUpperCase() !== target.tag);
            }
            if (settings.categoryRenderOptions) delete settings.categoryRenderOptions[target.tag];
        } else if (op.type === 'enabled') setChatSetupItemEnabled(settings, 'customField', target, op.enabled);
        else setChatSetupItemScope(settings, 'customField', target, op.scope);
        affectedModuleIds.push(target.id);
    }
    syncChatSetupCatalogs(settings);
    if (chatId) captureChatSetupRecord(settings);
    return { changes, created, affectedModuleIds: [...new Set(affectedModuleIds)] };
}
