import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';
import { CYOA_VISUAL_CONFIG_KEYS } from '../extensions/multihog/src/state/chat-setup.js';

export const CYOA_DEFAULTS = Object.freeze(buildDefaultSettings().cyoaConfig);
const visual = new Set(CYOA_VISUAL_CONFIG_KEYS);
const booleans = new Set(['useCustomPrompt', 'useDcInChoices', 'useEmojis', 'useXmlTag', 'useButtonTags', 'stripOldChoicesFromPrompt']);
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
const fail = message => { throw Object.assign(new Error(message), { status: 400, code: 'INVALID_CYOA_CONFIGURATION' }); };
const nameValid = name => typeof name === 'string' && name === name.trim() && !!name && name.length <= 100 && !reserved.has(name) && !/[\x00-\x1f]/.test(name);
export function validateCyoaSlots(slots) {
    if (!Array.isArray(slots) || !slots.length || slots.length > 32 || slots.some(slot => !object(slot)
        || !['narrative', 'normal', 'trait', 'prefix', 'custom'].includes(slot.type)
        || ['label', 'text', 'left', 'right'].some(key => slot[key] !== undefined && (typeof slot[key] !== 'string' || slot[key].length > 8000))
        || bytes(slot) > 16384)) fail('CYOA requires 1–32 bounded choice slots.');
}
export function validateCyoaIntent(operation) {
    const fields = { settings: ['values'], 'preset-save': ['name', 'slots', 'overwrite'], 'preset-import': ['name', 'slots'], 'preset-delete': ['name'] };
    if (!object(operation) || !Object.hasOwn(fields, operation.type)
        || Object.keys(operation).some(key => key !== 'type' && !fields[operation.type].includes(key))
        || fields[operation.type].some(key => !Object.hasOwn(operation, key))) fail('An explicit CYOA settings or preset intent is required.');
    if (operation.type === 'settings') {
        if (!object(operation.values) || !Object.keys(operation.values).length) fail('Explicit CYOA settings are required.');
        for (const [key, value] of Object.entries(operation.values)) {
            if (key === 'slots') validateCyoaSlots(value);
            else if (key === 'choiceMode') { if (![null, 'narrative', 'custom'].includes(value)) fail('Unknown CYOA choice mode.'); }
            else if (booleans.has(key)) { if (typeof value !== 'boolean') fail('CYOA flags must be boolean.'); }
            else if (key === 'customPromptText') { if (typeof value !== 'string' || value.length > 128 * 1024) fail('CYOA prompt exceeds 128 KiB.'); }
            else if (['buttonOpacity', 'mechBgOpacity'].includes(key)) { if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) fail('CYOA opacity must be between zero and one.'); }
            else if (visual.has(key)) { if (typeof value !== 'string' || !/^(?:#[0-9a-f]{6})?$/i.test(value)) fail('CYOA colors must be six-digit hex colors or the theme default.'); }
            else fail('Unknown CYOA preference.');
        }
    } else {
        if (!nameValid(operation.name)) fail('A bounded CYOA preset name is required.');
        if (operation.type !== 'preset-delete') validateCyoaSlots(operation.slots);
        if (operation.type === 'preset-save' && typeof operation.overwrite !== 'boolean') fail('Explicit preset overwrite intent is required.');
    }
    if (bytes(operation) > 2 * 1024 * 1024) fail('CYOA operation exceeds 2 MiB.');
}
export function parseCyoaPresetExport(text) {
    if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) fail('CYOA import exceeds 2 MiB.');
    let parsed; try { parsed = JSON.parse(text); } catch { fail('Could not parse the CYOA preset JSON.'); }
    if (parsed?.format !== 'multihog-cyoa-preset' || parsed.version !== 1) fail('Unrecognized CYOA preset export.');
    const operation = { type: 'preset-import', name: typeof parsed.name === 'string' ? parsed.name.trim() : parsed.name,
        slots: Array.isArray(parsed.slots) ? parsed.slots.map(slot => slot?.type === 'roll' ? { ...slot, type: 'narrative' } : slot) : parsed.slots };
    validateCyoaIntent(operation); return operation;
}
export function validCyoaAcknowledgement(result, operation, context) {
    const revisions = { 'global-config': context.globalView.revision,
        ...(context.chat ? { 'campaign-config': context.campaignView.revision } : {}) };
    return result?.ok === true && result.chatId === (context.chat?.chatId || '') && result.chatRevision === (context.chat?.revision ?? 0)
        && result.type === operation.type
        && Object.entries(revisions).every(([component, before]) => Number.isSafeInteger(result.revisions?.[component])
            && result.revisions[component] >= before && result.revisions[component] <= before + 1)
        && (operation.type === 'settings' || (nameValid(result.name) && (operation.type === 'preset-import' || result.name === operation.name)));
}
export function invalidCyoaConfiguration(value, changed) {
    try {
        for (const root of ['cyoaConfig', 'cyoaVisualConfig']) {
            if (!changed.includes(root) || value[root] === undefined) continue;
            const config = value[root];
            if (!object(config) || bytes(config) > 2 * 1024 * 1024) fail('CYOA configuration exceeds 2 MiB.');
            const values = Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'presets' && Object.hasOwn(CYOA_DEFAULTS, key)));
            if (Object.keys(values).length) validateCyoaIntent({ type: 'settings', values });
            if (Object.hasOwn(config, 'presets')) {
                if (!object(config.presets) || Object.keys(config.presets).length > 32) fail('CYOA presets exceed 32 records.');
                for (const [name, slots] of Object.entries(config.presets)) validateCyoaIntent({ type: 'preset-import', name, slots });
            }
        }
    } catch (error) { return error.message; }
    return null;
}

/** Produce owning leaf operations, retaining unrelated preferences and preset metadata. */
export function prepareCyoaIntent(global, campaign, operation) {
    validateCyoaIntent(operation);
    const globalOperations = [], campaignOperations = [];
    const add = (root, key, value) => {
        const current = root === 'cyoaVisualConfig' ? global[root] : campaign[root];
        if (JSON.stringify(current?.[key] ?? CYOA_DEFAULTS[key]) === JSON.stringify(value)) return;
        const operations = root === 'cyoaVisualConfig' ? globalOperations : campaignOperations;
        operations.push(JSON.stringify(value) === JSON.stringify(CYOA_DEFAULTS[key])
            ? { type: 'delete', path: [root, key] } : { type: 'set', path: [root, key], value: structuredClone(value) });
    };
    let name;
    if (operation.type === 'settings') {
        for (const [key, value] of Object.entries(operation.values)) add(visual.has(key) ? 'cyoaVisualConfig' : 'cyoaConfig', key, value);
    } else {
        const presets = structuredClone(campaign.cyoaConfig?.presets || {}); name = operation.name;
        if (operation.type === 'preset-import') {
            let suffix = 2;
            while (Object.hasOwn(presets, name)) { const tail = ` (${suffix++})`; name = operation.name.slice(0, 100 - tail.length) + tail; }
        }
        const exists = Object.hasOwn(presets, name);
        if (operation.type === 'preset-delete') {
            if (!exists) fail('The CYOA preset no longer exists.');
            delete presets[name]; campaignOperations.push({ type: 'delete', path: ['cyoaConfig', 'presets', name] });
        } else {
            if (operation.type === 'preset-save' && exists && !operation.overwrite) fail('The CYOA preset already exists.');
            presets[name] = structuredClone(operation.slots);
            if (Object.keys(presets).length > 32 || bytes(presets) > 2 * 1024 * 1024) fail('CYOA presets exceed 32 records or 2 MiB.');
            campaignOperations.push({ type: 'set', path: ['cyoaConfig', 'presets', name], value: presets[name] });
        }
    }
    return { globalOperations, campaignOperations, ...(name ? { name } : {}) };
}
