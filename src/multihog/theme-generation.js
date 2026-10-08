import { MultihogStateError } from './errors.js';

export const THEME_KEYS = Object.freeze(['bg', 'blur', 'border', 'text', 'text-muted', 'font', 'font-mono',
    'accent', 'accent-dim', 'accent-bg', 'card-border', 'shadow', 'header-bg', 'card-bg', 'card-header']
    .map(key => `--rt-custom-${key}`));

export function validateThemeIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent) || intent.kind !== 'tracker-theme'
        || Object.keys(intent).some(key => !['kind', 'description', 'iterate'].includes(key))
        || typeof intent.description !== 'string' || !intent.description.trim() || intent.description.length > 8_000
        || (intent.iterate !== undefined && typeof intent.iterate !== 'boolean')) {
        throw new MultihogStateError('A theme description of 1–8000 characters and an explicit theme intent are required.', 'INVALID_THEME_INTENT', 400);
    }
}

/** Prompt construction runs against the committed global picture inside the queue transaction. */
export function buildThemeGenerationPayload(intent, settings) {
    validateThemeIntent(intent);
    const current = intent.iterate && settings.customTheme ? settings.customTheme : null;
    return {
        messages: [
            { role: 'system', content: `You are a CSS theme designer for a dark-UI RPG tracker panel.
The user will describe a visual theme in plain language. Return ONLY a JSON object containing all these CSS custom properties:
${THEME_KEYS.join(', ')}.
Use backgrounds (prefer rgba transparency), blur(), complete border values, readable contrasting text colors, font-family stacks and a box-shadow value as appropriate to each property.
Make a coherent, beautiful theme that creatively follows the description. No markdown, explanation, URLs, imports, CSS rules or other keys. Values must be CSS value strings, not declarations.` },
            { role: 'user', content: current
                ? `CURRENT THEME STATE (JSON):\n${JSON.stringify(current)}\n\nUser wants to CHANGE this theme as follows: ${intent.description.trim()}`
                : `User description: ${intent.description.trim()}` },
        ], tools: [],
        policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true,
            structuredOutput: 'prefer', schemaName: 'tracker_theme', strictSchema: true,
            resultContract: 'tracker-theme-v1',
            jsonSchema: { type: 'object', additionalProperties: false, required: [...THEME_KEYS],
                properties: Object.fromEntries(THEME_KEYS.map(key => [key, { type: 'string', maxLength: 2_048 }])) } },
    };
}

/** Reject CSS declaration/rule/remote-resource injection; retain only the documented properties. */
export function parseGeneratedTheme(content) {
    if (typeof content !== 'string' || content.length > 40_000) {
        throw new MultihogStateError('The theme response is too large or empty.', 'INVALID_THEME_OUTPUT', 422);
    }
    const match = content.match(/\{[\s\S]*\}/);
    let parsed;
    try { parsed = JSON.parse(match?.[0] || ''); }
    catch { throw new MultihogStateError('The theme provider did not return a JSON object.', 'INVALID_THEME_OUTPUT', 422); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || Object.keys(parsed).some(key => !THEME_KEYS.includes(key))
        || THEME_KEYS.filter(key => !Object.hasOwn(parsed, key)).length > 3
        || Object.values(parsed).some(value => typeof value !== 'string' || !value.trim() || value.length > 2_048
            || /[{};<>\x00-\x1f]|(?:url|image|image-set|-webkit-image-set|cross-fade|paint|expression)\s*\(|(?:https?|data|file|javascript):|@import|\/\*|\\/i.test(value))) {
        throw new MultihogStateError('The provider returned unsupported or unsafe theme properties.', 'INVALID_THEME_OUTPUT', 422);
    }
    return Object.fromEntries(THEME_KEYS.filter(key => Object.hasOwn(parsed, key)).map(key => [key, parsed[key].trim()]));
}
