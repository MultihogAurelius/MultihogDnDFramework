import { buildDefaultSettings } from './defaults.js';
import {
    LOREBOOK_AGENT_FRAGMENT_KEYS,
    LOREBOOK_BASIC_FRAGMENT_KEYS,
    LOREBOOK_RUNTIME_FRAGMENT_KEYS,
} from './lorebook-runtime-fragments.js';

export const LOREBOOK_PROMPT_TEMPLATE_KEYS = Object.freeze([
    'routerBasicSystemPromptTemplate',
    'routerSystemPromptTemplate',
    'routerModularPromptTemplate',
    'routerAgentSharedContextTemplate',
    ...LOREBOOK_RUNTIME_FRAGMENT_KEYS,
]);

export function lorebookPromptTemplateKeys(scope = 'all') {
    return scope === 'basic'
        ? ['routerBasicSystemPromptTemplate', 'routerModularPromptTemplate', ...LOREBOOK_BASIC_FRAGMENT_KEYS]
        : scope === 'agent'
            ? ['routerSystemPromptTemplate', 'routerAgentSharedContextTemplate', ...LOREBOOK_AGENT_FRAGMENT_KEYS]
            : [...LOREBOOK_PROMPT_TEMPLATE_KEYS];
}

/**
 * Restore factory Lorebook Agent prompt templates without going through the
 * settings migration pipeline. Prompt-content upgrades are owned by the
 * Prompt Defaults Updated fingerprint/dialog flow.
 *
 * @param {Record<string, any>} settings
 * @param {'basic'|'agent'|'all'} [scope]
 * @param {Record<string, any>} [defaults]
 * @returns {Record<string, any>}
 */
export function resetLorebookPromptTemplates(settings, scope = 'all', defaults = buildDefaultSettings()) {
    if (!settings || !defaults) return settings;

    for (const key of lorebookPromptTemplateKeys(scope)) {
        settings[key] = String(defaults[key] ?? '');
    }

    return settings;
}

/**
 * Expand the explicitly dynamic portions of a stored Lorebook prompt without
 * mutating the stored template. SillyTavern macros such as {{user}} and
 * {{char}} are intentionally left alone unless supplied in `values`.
 *
 * @param {string} template
 * @param {Record<string, string|number|null|undefined>} values
 * @returns {string}
 */
export function expandLorebookPromptTemplate(template, values = {}) {
    let result = String(template || '');
    for (const [key, value] of Object.entries(values)) {
        result = result.replaceAll(`{{${key}}}`, () => String(value ?? ''));
    }
    return result;
}

/** Convert shipped examples from older saved prompts to the structured record fields. */
export function upgradeLegacyLorebookAgentPrompt(prompt) {
    return prompt
        .replace('include `Combat Profile:` inside `[CORE]` in a `record` item', 'set `record.fields["Combat Profile"]`')
        .replace('"content": "[CORE]\\nSpecies: …\\n[/CORE]"', '"fields": {"Species": "Human"}')
        .replace('"content": "[CORE]\\nA weathered tavern…\\n[/CORE]"', '"fields": {"Overview": "A weathered tavern."}')
        .replaceAll('"content": "[CORE]…"', '"fields": {"Overview": "…"}')
        .replace('they belong inside [CORE] as a patched identity field, edited in place.', 'use record.fields for new profiles or commit.core to patch an existing profile.')
        .replace('- **[CORE] by category:** NPC = structured fields inside [CORE] (see NPC instructions). LOC = plain [CORE], 1–2 sentences, no field headers. FAC = plain [CORE] wrapping permanent history/ideology, no field headers. QUEST/EVENT = no [CORE].',
            '- **Identity by category:** NPC uses the configured fields. LOC and FAC use fields.Overview. QUEST and EVENT use chronicle content.');
}
