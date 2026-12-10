import { buildDefaultSettings } from '../extensions/multihog/src/state/defaults.js';
import { KNOWN_TOGGLE_DEFAULTS, QUEST_POLICY_DEFAULTS } from './control-room-contract.js';
import { invalidCyoaConfiguration } from './cyoa-configuration-contract.js';
import { RNG_FIELDS } from './rng-configuration-contract.js';
import { CYOA_VISUAL_CONFIG_KEYS } from '../extensions/multihog/src/state/chat-setup.js';

const factory = buildDefaultSettings();
const sectionDefaults = { ...KNOWN_TOGGLE_DEFAULTS, ...QUEST_POLICY_DEFAULTS };
const booleanFields = [...RNG_FIELDS, 'npcRelationshipBars'];
export const NARRATIVE_PACING_MODES = Object.freeze(['normal', 'shorter_outputs', 'high_agency', 'downtime']);

export function validNarratorDefaults(value) {
    const record = input => input && typeof input === 'object' && !Array.isArray(input);
    if (!record(value)) return false;
    return Object.entries(value).every(([key, setting]) => {
        if (booleanFields.includes(key)) return typeof setting === 'boolean';
        if (key === 'narrativePacing') return NARRATIVE_PACING_MODES.includes(setting);
        if (key === 'syspromptModules') return record(setting)
            && Object.entries(setting).every(([tag, enabled]) => Object.hasOwn(sectionDefaults, tag) && typeof enabled === 'boolean');
        return key === 'cyoaConfig' && record(setting)
            && Object.keys(setting).every(field => Object.hasOwn(factory.cyoaConfig, field) && !CYOA_VISUAL_CONFIG_KEYS.includes(field))
            && !invalidCyoaConfiguration(value, [key]);
    });
}

/** Project saved preferences into a new campaign or the no-chat Main preview. */
export function narratorDefaultsForCampaign(defaults = {}) {
    const config = { ...defaults };
    if (defaults.syspromptModules) config.syspromptModules = { ...factory.syspromptModules, ...defaults.syspromptModules };
    if (Object.hasOwn(defaults.syspromptModules || {}, 'party_bench')) {
        const enabled = defaults.syspromptModules.party_bench;
        config.modules = { ...factory.modules, 'benched party': enabled, ...(enabled ? { party: true } : {}) };
    }
    return config;
}

export function narratorConfigurationComponent(target) {
    if (target.state === 'loaded' && target.chatId) return 'campaign-config';
    if (target.state === 'unloaded' && !target.chatId) return 'global-config';
    return null;
}

export function resolveNarratorDefaults(defaults, fields) {
    return Object.fromEntries(fields.map(key => [key, defaults?.[key] ?? factory[key]]));
}

export function readNarratorConfiguration(read, target, fields) {
    const component = narratorConfigurationComponent(target);
    if (!component) throw new Error('Narrator configuration is unavailable.');
    if (component === 'global-config') {
        const view = read(component, { fields: ['narratorDefaults'] });
        if (view.scopeId !== 'current') throw new Error('The narrator defaults are not loaded.');
        return resolveNarratorDefaults(view.value.narratorDefaults, fields);
    }
    const view = read(component, { chatId: target.chatId, fields });
    if (view.scopeId !== target.chatId) throw new Error('The narrator configuration campaign changed.');
    return view.value;
}

export function changeNarratorSectionDefault(defaults, key, enabled) {
    const sections = { ...defaults.syspromptModules, [key]: enabled };
    if (key === 'questsFrustration' && enabled && (sections.questsDeadlines ?? sectionDefaults.questsDeadlines) !== true) {
        throw new Error('Enable quest deadlines before frustration tracking.');
    }
    if (key === 'questsDeadlines' && !enabled) sections.questsFrustration = false;
    return { ...defaults, syspromptModules: sections };
}
