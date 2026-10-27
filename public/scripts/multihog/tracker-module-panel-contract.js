import { BLOCK_ORDER, DEFAULT_STOCK_PROMPTS, resolveTimePromptKey } from '../extensions/multihog/constants.js';
import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';
import { applyChatSetup } from '../extensions/multihog/src/state/chat-setup.js';
import { normalizeDisplayGroups, moveDisplayGroupInOrder } from '../extensions/multihog/src/features/display-groups.js';

const { modules: defaultModules, syspromptModules: defaultSections } = buildDefaultSettings();
const stock = tag => [...BLOCK_ORDER, 'BENCHED PARTY'].includes(tag);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const fail = message => { throw Object.assign(new Error(message), { code: 'INVALID_TRACKER_MODULE_INTENT', status: 400 }); };
const metadata = rows => (rows || []).map(row => Object.fromEntries(['id', 'tag', 'label', 'name', 'icon', 'scope', 'globalEnabled',
    'origin', 'customFieldTag', 'syspromptLibraryId'].filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])));

/** Resolve only panel metadata and owning leaves; no catalog prompt bodies or mutable facade. */
export function trackerModulePanelSettings(global, campaign, scheduler) {
    const settings = { trackerModuleDatabase: metadata(global.trackerModuleDatabase), gameSystemDatabase: metadata(global.gameSystemDatabase),
        setup: { customFieldStates: { ...campaign.setup?.customFieldStates }, gameSystemStates: { ...campaign.setup?.gameSystemStates } },
        modules: { ...defaultModules, ...campaign.modules },
        syspromptModules: { ...defaultSections, ...campaign.syspromptModules }, displayGroups: normalizeDisplayGroups(global.displayGroups),
        displayGroupsEnabled: global.displayGroupsEnabled === true, use24hTime: scheduler.use24hTime === true,
        useDdMmYyFormat: scheduler.useDdMmYyFormat === true };
    applyChatSetup(settings, settings.setup);
    const tags = [...BLOCK_ORDER, ...settings.customFields.map(field => String(field.tag).toUpperCase())];
    const valid = new Set(tags);
    const order = [...new Set([...(campaign.blockOrder || BLOCK_ORDER), ...tags])].filter(tag => valid.has(tag));
    return { modules: settings.modules, syspromptModules: settings.syspromptModules, customFields: settings.customFields,
        gameSystems: settings.gameSystems, displayGroups: settings.displayGroups, displayGroupsEnabled: settings.displayGroupsEnabled,
        use24hTime: settings.use24hTime, useDdMmYyFormat: settings.useDdMmYyFormat,
        blockOrder: order.filter(tag => tag !== 'QUESTS' || settings.syspromptModules.quests !== false), fullOrder: order };
}
export function validateTrackerModuleOperation(operation) {
    const keys = { enabled: ['type', 'tag', 'enabled'], reset: ['type', 'tag'], move: ['type', 'target', 'direction'], 'move-group': ['type', 'groupId', 'direction'] };
    if (!operation || !Object.hasOwn(keys, operation.type) || Object.keys(operation).some(key => !keys[operation.type].includes(key))) fail('Choose a known module action.');
    if (['enabled', 'reset'].includes(operation.type) && !stock(operation.tag)) fail('Choose a stock module.');
    if (operation.type === 'enabled' && typeof operation.enabled !== 'boolean') fail('Explicit module activation is required.');
    if (['move', 'move-group'].includes(operation.type) && !['up', 'down'].includes(operation.direction)) fail('Choose a module movement direction.');
    if (operation.type === 'move') {
        const target = operation.target;
        if (!target || (target.kind === 'stock' ? Object.keys(target).sort().join() !== 'kind,tag' || !BLOCK_ORDER.includes(target.tag)
            : target.kind !== 'custom' || Object.keys(target).sort().join() !== 'id,kind' || !uuid(target.id))) fail('An immutable stock tag or custom module UUID is required.');
    }
    if (operation.type === 'move-group' && (typeof operation.groupId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(operation.groupId))) fail('An immutable display-group ID is required.');
}
export function trackerModuleOperations(settings, operation) {
    validateTrackerModuleOperation(operation);
    if (operation.type === 'enabled') {
        const values = { [`modules.${operation.tag.toLowerCase()}`]: operation.enabled };
        if (operation.tag === 'PARTY' && !operation.enabled) Object.assign(values, { 'modules.benched party': false, 'syspromptModules.party_bench': false });
        if (operation.tag === 'BENCHED PARTY') Object.assign(values, { 'syspromptModules.party_bench': operation.enabled,
            ...(operation.enabled ? { 'modules.party': true } : {}) });
        return Object.entries(values).filter(([path, value]) => {
            const [field, key] = path.split('.'); return settings[field][key] !== value;
        }).map(([path, value]) => {
            const [field, key] = path.split('.'), factory = field === 'modules' ? defaultModules[key] : defaultSections[key];
            return value === factory ? { type: 'delete', path } : { type: 'set', path, value };
        });
    }
    if (operation.type === 'reset') {
        const key = operation.tag === 'TIME' ? resolveTimePromptKey(settings) : operation.tag.toLowerCase();
        if (!Object.hasOwn(DEFAULT_STOCK_PROMPTS, key)) fail('The stock prompt is unavailable.');
        return [{ type: 'delete', path: `stockPrompts.${key}` }];
    }
    let next = [...settings.fullOrder];
    if (operation.type === 'move-group') {
        const group = settings.displayGroups.find(row => row.id === operation.groupId);
        if (!group) fail('The inspected display group no longer exists.');
        // Move only visible members; disabled quest policy must not silently reorder a hidden module.
        const visible = new Set(settings.blockOrder);
        const moved = moveDisplayGroupInOrder(settings.blockOrder, group.members.filter(tag => visible.has(tag)), operation.direction);
        let index = 0;
        next = next.map(tag => visible.has(tag) ? moved[index++] : tag);
    } else {
        const target = operation.target.kind === 'stock' ? operation.target.tag
            : settings.customFields.find(row => row.id === operation.target.id)?.tag?.toUpperCase();
        if (!target || !settings.blockOrder.includes(target)) fail('The inspected module is unavailable.');
        const active = tag => BLOCK_ORDER.includes(tag) ? settings.modules[tag.toLowerCase()] !== false
            : settings.customFields.find(row => row.tag.toUpperCase() === tag)?.enabled === true;
        const pool = settings.blockOrder.filter(tag => active(tag) === active(target));
        const peer = pool[pool.indexOf(target) + (operation.direction === 'up' ? -1 : 1)];
        if (peer) { const a = next.indexOf(target), b = next.indexOf(peer); [next[a], next[b]] = [next[b], next[a]]; }
    }
    if (JSON.stringify(next) === JSON.stringify(settings.fullOrder)) return [];
    const factory = [...new Set([...BLOCK_ORDER, ...settings.customFields.map(row => row.tag.toUpperCase())])];
    return JSON.stringify(next) === JSON.stringify(factory) ? [{ type: 'delete', path: 'blockOrder' }]
        : [{ type: 'set', path: 'blockOrder', value: next }];
}
