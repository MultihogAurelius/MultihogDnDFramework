import { DEFAULT_MODULES } from '../extensions/multihog/src/state/default-modules.js';

export const LORE_DEFINITION_FIELDS = Object.freeze(['routerModules', 'routerCustomTags']);
const invalid = message => Object.assign(new TypeError(message), { code: 'INVALID_LORE_DEFINITION', status: 400 });
const tagPattern = /^[A-Z][A-Z0-9_]{0,31}$/;
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
export function validateLoreDefinitionOperation(op) {
    if (!plain(op) || Object.keys(op).some(key => !['type', 'id', 'field', 'value'].includes(key))) throw invalid('An explicit lore definition operation is required.');
    const stock = ['stock-set', 'stock-reset'].includes(op.type), custom = ['custom-set', 'custom-delete'].includes(op.type);
    if (!stock && !custom && op.type !== 'custom-create') throw invalid('Unknown lore definition operation.');
    if (stock && (!Object.hasOwn(DEFAULT_MODULES, op.id) || op.id === 'world')) throw invalid('Choose an editable stock lore category.');
    if (custom && (typeof op.id !== 'string' || !tagPattern.test(op.id))) throw invalid('The captured custom category code is required.');
    if (op.type === 'custom-create' && ['id', 'field', 'value'].some(key => Object.hasOwn(op, key))) throw invalid('Custom category creation allocates its code on the server.');
    if (['stock-reset', 'custom-delete'].includes(op.type) && ['field', 'value'].some(key => Object.hasOwn(op, key))) throw invalid('This lore operation does not accept field values.');
    if (op.type.endsWith('-set')) {
        if (!(stock ? ['enabled', 'instruction', 'format'] : ['tag', 'instruction', 'format']).includes(op.field)) throw invalid('Choose an owning lore definition field.');
        if (op.field === 'enabled' ? typeof op.value !== 'boolean' : typeof op.value !== 'string') throw invalid('Invalid lore definition value.');
        if (op.field === 'tag' && !tagPattern.test(op.value)) throw invalid('Category codes use 1–32 uppercase letters, digits or underscores and start with a letter.');
        if (op.field === 'instruction' && new TextEncoder().encode(op.value).byteLength > 256 * 1024) throw invalid('Lore instructions must fit within 256 KiB.');
        if (op.field === 'format' && (op.value.length > 2048 || op.value.split('|').length > 32
            || op.value.split('|').length < 2 || op.value.split('|').some(part => !part.trim() || part.trim().length > 160))) throw invalid('Use 2–32 nonempty lore slots of at most 160 characters each.');
    }
    return op;
}

/** Category codes are explicit selectors at the inspected global revision; array indexes never are. */
export function prepareLoreDefinitionOperation(value, op) {
    validateLoreDefinitionOperation(op);
    const modules = structuredClone(value.routerModules || {}), tags = structuredClone(value.routerCustomTags || []);
    if (!plain(modules) || !Array.isArray(tags)) throw invalid('Lore definitions are malformed.');
    const reserved = new Set(Object.values(DEFAULT_MODULES).map(row => row.tag));
    const codes = tags.map(row => row?.tag);
    if (codes.some(code => typeof code !== 'string' || !tagPattern.test(code) || reserved.has(code)) || new Set(codes).size !== codes.length) throw invalid('Custom category codes must be valid and unique.');
    let field, id;
    if (op.type.startsWith('stock-')) {
        field = 'routerModules'; id = `stock:${op.id}`;
        const row = { ...(modules[op.id] || {}) };
        if (op.type === 'stock-reset') { delete row.instruction; delete row.format; }
        else row[op.field] = op.value;
        for (const key of Object.keys(row)) if (Object.hasOwn(DEFAULT_MODULES[op.id], key) && row[key] === DEFAULT_MODULES[op.id][key]) delete row[key];
        if (Object.keys(row).length) modules[op.id] = row; else delete modules[op.id];
    } else {
        field = 'routerCustomTags';
        if (op.type === 'custom-create') {
            if (tags.length >= 64) throw invalid('Keep at most 64 custom lore categories.');
            let code = 'NEW_TAG', suffix = 2; while (codes.includes(code) || reserved.has(code)) code = `NEW_TAG_${suffix++}`;
            tags.push({ tag: code, instruction: 'New instructions...', format: 'Name | Description | Keywords' }); id = `custom:${code}`;
        } else {
            const index = tags.findIndex(row => row.tag === op.id);
            if (index < 0) throw Object.assign(new Error('The inspected custom category no longer exists.'), { code: 'LORE_DEFINITION_NOT_FOUND', status: 409 });
            id = `custom:${op.id}`;
            if (op.type === 'custom-delete') tags.splice(index, 1);
            else {
                if (op.field === 'tag' && op.value !== op.id && (codes.includes(op.value) || reserved.has(op.value))) throw invalid('That category code is already in use.');
                tags[index][op.field] = op.value;
                if (op.field === 'tag') id = `custom:${op.value}`;
            }
        }
    }
    const next = field === 'routerModules' ? modules : tags;
    return { field, value: next, remove: Object.keys(next).length === 0, affectedIds: [id] };
}
