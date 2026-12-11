import { MultihogStateError } from './errors.js';
import { BLOCK_ORDER, DEFAULT_STOCK_PROMPTS, resolveTimePromptKey } from '../../public/scripts/extensions/multihog/constants.js';
import { resolveCatalogSettings } from '../../public/scripts/multihog/managed-main.js';
import { MARKER_TYPE_MAP, MARKER_TOKEN_RE, getMarkerLibraryKeys } from '../../public/scripts/multihog/rendering-markers.js';

const keys = ['tag', 'label', 'icon', 'prompt', 'template'];
const limits = { tag: 64, label: 160, icon: 64, prompt: 32_000, template: 16_000 };
const fail = message => new MultihogStateError(message, 'INVALID_CUSTOM_FIELD_OUTPUT', 422);

export function validateCustomFieldIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent) || intent.kind !== 'custom-field'
        || Object.keys(intent).some(key => !['kind', 'description'].includes(key))
        || typeof intent.description !== 'string' || !intent.description.trim() || intent.description.length > 8_000) {
        throw new MultihogStateError('A custom field description of 1–8000 characters is required.', 'INVALID_CUSTOM_FIELD_INTENT', 400);
    }
}

export function customFieldTags(settings) {
    return [...new Set([...BLOCK_ORDER, ...(settings.customFields || []).map(field => String(field.tag || '').toUpperCase())])];
}

/** Only committed configuration and the authoritative Main slot become model context. */
export function buildCustomFieldGenerationPayload(intent, sparse, main, { editingField = null } = {}) {
    validateCustomFieldIntent(intent);
    // This is a global catalog editor, not an active campaign's setup projection.
    const settings = resolveCatalogSettings(sparse);
    const fields = BLOCK_ORDER.filter(tag => (tag !== 'QUESTS' || settings.syspromptModules?.quests !== false)
        && settings.modules?.[tag] !== false).map(tag => {
        const key = tag === 'TIME' ? resolveTimePromptKey(settings) : tag.toLowerCase();
        return `[${tag}] (Stock Module)\nPrompt: ${settings.stockPrompts?.[key] || DEFAULT_STOCK_PROMPTS[key] || ''}`;
    });
    fields.push(...(settings.customFields || []).filter(field => field.enabled).map(field =>
        `[${field.tag}] (Custom Field: ${field.label})\nPrompt: ${field.prompt}\nTemplate: ${field.template}`));
    const reservedTags = customFieldTags(settings).filter(tag => tag !== editingField?.tag);
    const task = editingField
        ? `Revise this field, retaining exactly tag ${editingField.tag}:\n${JSON.stringify(Object.fromEntries(keys.map(key => [key, editingField[key] || ''])))}\nRequested changes`
        : 'Create this field';
    return {
        messages: [
            { role: 'system', content: `You generate configuration for Multihog's game state tracker. Return only JSON with exactly tag, label, icon, prompt, template.
Use an UPPERCASE_FIELD_ID with underscores, a human-readable label, and one emoji icon. Do not use any reserved field ID, even if its module is disabled.
${editingField ? 'Preserve unrelated mechanics and the existing instruction structure; revise only what the user asks. Keep clear formatting guidance and examples.' : 'Start prompt with 1–3 clear instruction sentences, followed by a newline and a line starting with the literal uppercase label "FORMAT:" describing the layout, followed by a newline and a line starting with the literal uppercase label "EXAMPLE:" showing realistic example output. Both labels are mandatory, even for simple fields.'} Gameplay only sees prompt, not template.
Template must match the instructions and use at least one documented rendering marker. ${editingField ? 'Preserve existing syntax unless a change is requested.' : 'Never use asterisks anywhere; use ((HIGHLIGHT)) for emphasis.'}
For comma-separated pills put the marker once at the start of the list, not on every item. Markers may use a named-color suffix or inline color override, e.g. ((PILLPINK)), ((BAR - #E5FFCC)).
Rendering markers:
${getMarkerLibraryKeys().map(key => `((${key})) ${MARKER_TYPE_MAP[key].example}`).join('\n')}
Reserved IDs: ${reservedTags.join('; ')}
Use the current Main prompt and enabled fields as reference. Complement their mechanics and style without duplicating them.` },
            { role: 'user', content: `<current_prompt>\n${main || settings.systemPromptTemplate || ''}\n</current_prompt>\n<existing_fields>\n${fields.join('\n\n')}\n</existing_fields>\n${task}: ${intent.description.trim()}` },
        ], tools: [], policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true,
            structuredOutput: 'prefer', schemaName: 'custom_field', strictSchema: true,
            resultContract: 'custom-field-v1', reservedTags, ...(editingField ? { targetTag: editingField.tag } : {}),
            jsonSchema: { type: 'object', additionalProperties: false, required: keys,
                properties: Object.fromEntries(keys.map(key => [key, { type: 'string', minLength: 1, maxLength: limits[key] }])) } },
    };
}

/** No timestamp-based collision renaming, partial object or arbitrary marker reaches the preview. */
export function parseGeneratedCustomField(content, reservedTags = [], { editingTag = null } = {}) {
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 128_000) throw fail('Custom field response is too large.');
    const text = content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1');
    let field;
    try { field = JSON.parse(text); } catch { throw fail('The provider did not return a custom field JSON object.'); }
    if (!field || typeof field !== 'object' || Array.isArray(field) || Object.keys(field).length !== keys.length
        || Object.keys(field).some(key => !keys.includes(key))
        || keys.some(key => typeof field[key] !== 'string' || !field[key].trim() || field[key].length > limits[key]
            || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(field[key]) || (!editingTag && field[key].includes('*')))) throw fail('Custom field properties violate their format or size contract.');
    field = Object.fromEntries(keys.map(key => [key, field[key].trim()]));
    if (!(editingTag ? /^[A-Z0-9_]{1,64}$/ : /^[A-Z][A-Z0-9_]{0,63}$/).test(field.tag)
        || (editingTag && field.tag !== editingTag) || reservedTags.some(tag => String(tag).toUpperCase() === field.tag)) throw fail('Custom field ID is invalid, changed or already exists.');
    if ([...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(field.icon)].length !== 1
        || !/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(field.icon)) throw fail('Custom field icon must be one emoji.');
    if (!editingTag && !/(?:^|[\n.!?])[ \t]*FORMAT(?: [A-Z ]+)?[ \t]*:[\s\S]+?(?:^|[\n.!?])[ \t]*EXAMPLE(?: [A-Z ]+)?[ \t]*:\s*\S/i.test(field.prompt)) throw fail('Custom field instructions require FORMAT and EXAMPLE sections.');
    const markers = [...field.template.matchAll(/\(\(([^)]+)\)\)/g)].map(match => match[1]);
    if (!markers.length || markers.some(marker => MARKER_TOKEN_RE.exec(`((${marker}))`)?.[0] !== `((${marker}))`)) {
        throw fail('Custom field template requires documented rendering markers.');
    }
    return field;
}
