import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';
import { applyChatSetup } from '../extensions/multihog/src/state/chat-setup.js';
import { findActiveUnlockedBaseOverride, isBaseSectionEnabled } from '../extensions/multihog/src/state/section-enabled.js';
import { extractTopLevelSections, isBlankSectionContent, normalizeSectionOrder, transformBaseSectionContent } from './prompt-sections.js';
import { buildModulesInstructionText } from './module-prompt.js';

function fillDefaults(target, defaults) {
    for (const [key, value] of Object.entries(defaults)) {
        if (target[key] === undefined) target[key] = structuredClone(value);
        else if (value && typeof value === 'object' && !Array.isArray(value)
            && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
            fillDefaults(target[key], value);
        }
    }
    return target;
}

/** Resolve a definition editor, not a campaign activation projection. */
export function resolveCatalogSettings(values = {}) {
    return fillDefaults(structuredClone(values), buildDefaultSettings());
}

/** Prompt activation always comes from the committed campaign scope. */
export function resolvePromptSettings(values = {}) {
    const settings = resolveCatalogSettings(values);
    applyChatSetup(settings, settings.setup);
    return settings;
}

/** Pure Main assembly. Power/pause affects runtime behavior, not Main ownership. */
export function buildManagedMainPrompt(rawText, values = {}) {
    const settings = resolvePromptSettings(values);
    const sections = extractTopLevelSections(rawText);
    const base = new Map(sections.map(section => [section.tag, section.content]));
    const library = settings.customSyspromptLibrary || [];
    const pieces = normalizeSectionOrder(settings, sections).map(key => {
        if (key.startsWith('lib:')) {
            const item = library.find(entry => entry.id === key.slice(4));
            return item?.enabled && !isBlankSectionContent(item.content) ? item.content : '';
        }
        const tag = key.slice(5);
        if (tag === 'CYOA_mode') return '';
        if (settings.allToolsRng && ['rng_system', 'combat'].includes(tag)) return transformBaseSectionContent(tag, '', settings);
        const override = findActiveUnlockedBaseOverride(library, tag);
        if (override) return override.enabled && !isBlankSectionContent(override.content) ? override.content : '';
        return isBaseSectionEnabled(tag, settings) ? transformBaseSectionContent(tag, base.get(tag) || '', settings) : '';
    }).filter(Boolean);
    let content = pieces.join('\n\n');
    if (content.includes('{{modulesText}}')) content = content.replace('{{modulesText}}', buildModulesInstructionText(settings));
    if (!settings.rngEnabled && !settings.allToolsRng) {
        content = content.replace(/.*RollTheDice(?:D100)?.*\n?/gi, '')
            .replace(/.*\[RNG_QUEUE(?:_d100)?\s+v[\d.]+[^\]]*\].*\n?/gi, '');
    }
    return content.replace(/\n{3,}/g, '\n\n').trim();
}
