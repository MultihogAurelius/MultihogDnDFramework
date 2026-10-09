import { MultihogStateError } from './errors.js';
import { BLOCK_ORDER, DEFAULT_STOCK_PROMPTS } from '../../public/scripts/extensions/multihog/constants.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { buildCustomFieldGenerationPayload } from './custom-field-generation.js';

const fieldKeys = ['tag', 'label', 'icon', 'prompt', 'template'];
const limits = { tag: 64, label: 160, icon: 64, prompt: 32_000, template: 16_000 };
const invalid = message => new MultihogStateError(message, 'INVALID_MODULE_EDIT_INTENT', 400);

export function validateModuleEditIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)
        || !['custom-module-edit', 'stock-module-edit'].includes(intent.kind)
        || typeof intent.description !== 'string' || !intent.description.trim() || intent.description.length > 8_000
        || Object.keys(intent).some(key => !['kind', 'description', 'target', 'draft'].includes(key))
        || typeof intent.target !== 'string') throw invalid('An explicit module target and a description of 1–8000 characters are required.');
    if (intent.kind === 'stock-module-edit') {
        if (!Object.hasOwn(DEFAULT_STOCK_PROMPTS, intent.target)
            || (intent.draft !== undefined && (typeof intent.draft !== 'string' || intent.draft.length > 32_000))) {
            throw invalid('Stock module targets must be known factory prompt keys with bounded draft text.');
        }
    } else {
        if (!/^[A-Z0-9_]{1,64}$/.test(intent.target) || BLOCK_ORDER.includes(intent.target)) throw invalid('A non-stock custom module tag is required.');
        if (intent.draft !== undefined && (!intent.draft || typeof intent.draft !== 'object' || Array.isArray(intent.draft)
            || Object.keys(intent.draft).some(key => !fieldKeys.includes(key))
            || Object.entries(intent.draft).some(([key, value]) => typeof value !== 'string' || value.length > limits[key])
            || (intent.draft.tag !== undefined && intent.draft.tag !== intent.target))) {
            throw invalid('Custom module draft properties must be bounded and retain the targeted tag. Save a manual rename before asking AI to revise it.');
        }
    }
}

export function buildModuleEditPayload(intent, values, main) {
    validateModuleEditIntent(intent);
    const settings = resolvePromptSettings({ ...values, chatSetupLinkEnabled: false });
    if (intent.kind === 'custom-module-edit') {
        const matches = (settings.customFields || []).filter(field => String(field.tag || '').toUpperCase() === intent.target);
        if (matches.length !== 1) throw new MultihogStateError('The targeted custom module does not exist uniquely.', 'MODULE_TARGET_NOT_FOUND', 404);
        const field = { ...matches[0], ...intent.draft, tag: intent.target };
        return buildCustomFieldGenerationPayload({ kind: 'custom-field', description: intent.description }, settings, main, { editingField: field });
    }
    const configured = settings.stockPrompts?.[intent.target] ?? DEFAULT_STOCK_PROMPTS[intent.target];
    return { messages: [
        { role: 'system', content: `You revise the instruction prompt for Multihog's stock module [${intent.target}].
Explain what variables to track, when to increment/decrement them and how to format them. Follow the user's requested changes while keeping the existing module's identity and unrelated mechanics intact.
Write concise, direct, authoritative instructions for an AI. Return only raw prompt text, never markdown fences, HTML wrappers or a JSON envelope.` },
        { role: 'user', content: `CURRENT MAIN:\n${main || settings.systemPromptTemplate || ''}\n\nCONFIGURED CUSTOM MODULES:\n${(settings.customFields || []).map(field => `[${field.tag}] ${field.label}`).join('\n') || '(none)'}\n\nCURRENT PROMPT:\n${intent.draft ?? configured}\n\nREQUESTED REVISIONS:\n${intent.description.trim()}` },
    ], tools: [], policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true,
        resultContract: 'stock-module-v1', targetKey: intent.target } };
}

export function parseGeneratedStockPrompt(content) {
    if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content, 'utf8') > 128_000
        || content.length > 32_000 || /```|<\/?(?:html|script|style|iframe|body)\b|[\x00-\x08\x0b\x0c\x0e-\x1f]/i.test(content)) {
        throw new MultihogStateError('The provider did not return bounded raw module instructions.', 'INVALID_STOCK_MODULE_OUTPUT', 422);
    }
    return content.trim();
}
