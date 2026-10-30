import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { buildDefaultSettings } from '../../public/scripts/extensions/multihog/src/state/defaults.js';
import { DEFAULT_MODULES } from '../../public/scripts/extensions/multihog/src/state/default-modules.js';
import { MultihogStateError } from './errors.js';

/** Configuration belongs to the queued turn; state belongs to its committed pipeline. */
export function generationSettings(repository, run, stateComponents) {
    const snapshot = run.promptSnapshot?.components;
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        throw new MultihogStateError('The queued turn configuration is unavailable.',
            'GENERATION_CONFIGURATION_REQUIRED', 409);
    }
    const configuration = [MULTIHOG_COMPONENTS.GLOBAL_CONFIG, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG]
        .map(component => {
            // A sparse snapshot legitimately omits components with no overrides.
            const value = snapshot[component]?.value ?? {};
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new MultihogStateError('The queued turn configuration is unavailable.',
                    'GENERATION_CONFIGURATION_REQUIRED', 409, { component });
            }
            return value;
        });
    const state = stateComponents.map(component => {
        if ([MULTIHOG_COMPONENTS.GLOBAL_CONFIG, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG].includes(component)) {
            throw new TypeError('Live configuration cannot be read by a queued generation.');
        }
        return repository.getComponent('campaign', run.chatId, component).value;
    });
    // Detach nested values: prompt preparation may normalize settings in memory.
    const settings = Object.assign(buildDefaultSettings(), structuredClone(Object.assign({}, ...configuration, ...state)));
    settings.routerModules = { ...settings.routerModules };
    for (const [id, defaults] of Object.entries(DEFAULT_MODULES)) settings.routerModules[id] = { ...structuredClone(defaults), ...settings.routerModules[id] };
    return settings;
}
