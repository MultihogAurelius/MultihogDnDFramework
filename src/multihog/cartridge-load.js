import { createHash } from 'node:crypto';
import { getFactoryCartridgePayload, CARTRIDGE_PAYLOAD_GROUPS } from '../../public/scripts/extensions/multihog/src/state/factory-and-diff.js';
import { CYOA_VISUAL_CONFIG_KEYS, captureChatSetupRecord, syncChatSetupCatalogs } from '../../public/scripts/extensions/multihog/src/state/chat-setup.js';
import { credentialConfigPaths } from '../../public/scripts/multihog/configuration-policy.js';
import { MultihogStateError } from './errors.js';
import { remapCustomModuleReferences } from './custom-module-actions.js';
import { removeGameSystemReferences } from './game-system-approval.js';
import { resolveCatalogSettings } from '../../public/scripts/multihog/managed-main.js';

const fail = message => { throw new MultihogStateError(message, 'INVALID_CARTRIDGE_LOAD', 400); };
const catalogs = { customFields: 'trackerModuleDatabase', customSyspromptLibrary: 'syspromptSnippetDatabase', gameSystems: 'gameSystemDatabase' };

function legacyCatalogUuid(field, id) {
    if (typeof id !== 'string' || !/^\d{13}$/.test(id)) return id;
    // The old editors used Date.now() strings. Keep their identity stable across loads.
    const bytes = createHash('sha256').update(`multihog:cartridge-catalog:${field}:${id}`).digest();
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.subarray(0, 16).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizeLegacyCatalogIds(settings) {
    for (const field of Object.keys(catalogs)) {
        for (const row of Array.isArray(settings[field]) ? settings[field] : []) {
            if (!row || typeof row !== 'object') continue;
            row.id = legacyCatalogUuid(field, row.id);
            if (field === 'gameSystems' && row.syspromptLibraryId) {
                row.syspromptLibraryId = legacyCatalogUuid('customSyspromptLibrary', row.syspromptLibraryId);
            }
        }
    }
    if (Array.isArray(settings.syspromptSectionOrder)) {
        settings.syspromptSectionOrder = settings.syspromptSectionOrder.map(key =>
            typeof key === 'string' && key.startsWith('lib:') ? `lib:${legacyCatalogUuid('customSyspromptLibrary', key.slice(4))}` : key);
    }
}

export function validateCartridgeLoad(input) {
    const keys = ['chatId', 'expectedChatRevision', 'expectedGlobalRevision', 'expectedCampaignRevision', 'mutationId', 'cartridgeId', 'groups'];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))
        || typeof input.cartridgeId !== 'string' || !input.cartridgeId || input.cartridgeId.length > 160
        || !Array.isArray(input.groups) || !input.groups.length || new Set(input.groups).size !== input.groups.length
        || input.groups.some(id => !CARTRIDGE_PAYLOAD_GROUPS.some(group => group.id === id))) fail('Select known, unique cartridge groups and an immutable cartridge ID.');
}

/** Resolve stored authority, never an incoming configuration snapshot. */
export function applyCartridgeLoad(settings, stored, groups) {
    const factory = getFactoryCartridgePayload();
    const payload = stored.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Buffer.byteLength(JSON.stringify(payload)) > 2 * 1024 * 1024
        || credentialConfigPaths(payload).length || Object.keys(payload).some(key => !Object.hasOwn(factory, key))) fail('The stored cartridge payload is invalid.');
    const keys = [...new Set(groups.flatMap(id => CARTRIDGE_PAYLOAD_GROUPS.find(group => group.id === id).keys))];
    const before = structuredClone(settings);
    const expanded = resolveCatalogSettings(payload);
    normalizeLegacyCatalogIds(expanded);
    for (const key of keys) {
        const value = Object.hasOwn(payload, key) ? payload[key] : factory[key];
        const expected = factory[key];
        if (value === null || Array.isArray(value) !== Array.isArray(expected) || typeof value !== typeof expected
            || (Array.isArray(value) && value.length > 1000)
            || (typeof value === 'number' && !Number.isFinite(value))) fail(`Invalid stored cartridge field: ${key}.`);
        settings[key] = structuredClone(expanded[key]);
    }
    const removed = { modules: [], snippets: [], systems: [] };
    for (const [field, database] of Object.entries(catalogs)) {
        if (!keys.includes(field)) continue;
        const rows = settings[field];
        const ids = new Set(), tags = new Set();
        for (const row of rows) {
            if (!row || typeof row !== 'object' || typeof row.id !== 'string'
                || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id) || ids.has(row.id)
                || !['chat', 'global'].includes(row.scope) || typeof row.enabled !== 'boolean') fail('Catalog definitions require unique immutable UUIDs, scope and activation.');
            ids.add(row.id);
            if (field === 'customFields' && (typeof row.tag !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(row.tag) || tags.has(row.tag))) fail('Module tags must be unique and valid.');
            tags.add(row.tag);
        }
        if (field === 'customFields') removed.modules = before[field].filter(row => !rows.some(next => next.id === row.id && next.tag === row.tag)).map(row => ({ oldTag: row.tag, newTag: null }));
        if (field === 'customSyspromptLibrary') removed.snippets = before[field].filter(row => !ids.has(row.id)).map(row => row.id);
        if (field === 'gameSystems') removed.systems = before[field].filter(row => !ids.has(row.id));
        settings[database] = structuredClone(rows); keys.push(database);
    }
    for (const system of settings.gameSystems) {
        if ((system.syspromptLibraryId && !settings.customSyspromptLibrary.some(row => row.id === system.syspromptLibraryId))
            || (system.customFieldTag && !settings.customFields.some(row => row.tag === system.customFieldTag))) fail('Select the associated catalog groups together; a bundle cannot reference missing definitions.');
    }
    if (keys.includes('cyoaConfig')) {
        settings.cyoaVisualConfig = Object.fromEntries(CYOA_VISUAL_CONFIG_KEYS.filter(key => Object.hasOwn(settings.cyoaConfig, key)).map(key => [key, settings.cyoaConfig[key]]));
        for (const key of CYOA_VISUAL_CONFIG_KEYS) delete settings.cyoaConfig[key];
        keys.push('cyoaVisualConfig');
    }
    if (keys.includes('npcSectionPresets')) { delete settings._activePreset_npcSectionPresets; keys.push('_activePreset_npcSectionPresets'); }
    if (keys.includes('pcSectionPresets')) { delete settings._activePreset_pcSectionPresets; keys.push('_activePreset_pcSectionPresets'); }
    remapCustomModuleReferences(settings, removed.modules);
    for (const system of removed.systems) removeGameSystemReferences(settings, system);
    if (Array.isArray(settings.syspromptSectionOrder)) settings.syspromptSectionOrder = settings.syspromptSectionOrder.filter(key => !removed.snippets.some(id => key === `lib:${id}`));
    if (removed.modules.length || removed.systems.length || removed.snippets.length) keys.push('blockOrder', 'modulePageSizes', 'syspromptSectionOrder');
    syncChatSetupCatalogs(settings); captureChatSetupRecord(settings); keys.push('setup');
    return { keys: [...new Set(keys)], removed };
}
