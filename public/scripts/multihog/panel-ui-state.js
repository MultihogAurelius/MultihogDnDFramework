import { AGENT_TERMINAL_TAB_IDS } from '../extensions/multihog/src/ui/panel/agent-terminal.js';

export const PANEL_UI_DEFINITIONS = Object.freeze({
    trackerCollapsed: Object.freeze(['rpg_tracker_collapsed', false]),
    agentCollapsed: Object.freeze(['rpg_tracker_agent_collapsed', false]),
    agentSettingsOpen: Object.freeze(['rpg_tracker_agent_settings_open', true]),
    agentModulesOpen: Object.freeze(['rpg_tracker_agent_modules_open', true]),
    agentConsoleOpen: Object.freeze(['rpg_tracker_agent_console_open', true]),
    agentMapEvolutionOpen: Object.freeze(['rpg_tracker_agent_map_evo_open', false]),
    agentWorldOpen: Object.freeze(['rpg_tracker_agent_world_open', false]),
    agentKeysCollapsed: Object.freeze(['rpg_tracker_agent_keys_collapsed', false]),
    renderedViewActive: Object.freeze(['rpg_tracker_rendered_view_active', true]),
    agentTerminalTab: Object.freeze(['rpg_tracker_agent_terminal_tab', 'lorebook_agent']),
});

/** A closed UI-only storage owner. Campaign/configuration values are never accepted. */
export function createPanelUiState({ storage = () => globalThis.localStorage } = {}) {
    const memory = new Map(), volatile = new Set();
    const definition = key => {
        if (!Object.hasOwn(PANEL_UI_DEFINITIONS, key)) throw new TypeError('Unknown panel UI preference.');
        return PANEL_UI_DEFINITIONS[key];
    };
    const valid = (key, value) => key === 'agentTerminalTab' ? AGENT_TERMINAL_TAB_IDS.includes(value) : typeof value === 'boolean';
    function read(key) {
        const [storageKey, fallback] = definition(key);
        if (volatile.has(key)) return memory.get(key);
        try {
            const target = storage();
            if (target) {
                const text = target.getItem(storageKey);
                const value = typeof fallback === 'boolean' ? (text === 'true' ? true : text === 'false' ? false : fallback) : text;
                return valid(key, value) ? value : fallback;
            }
        } catch { /* Private/embedded browsers may deny UI storage. */ }
        return memory.has(key) ? memory.get(key) : fallback;
    }
    function set(key, value) {
        const [storageKey] = definition(key);
        if (!valid(key, value)) throw new TypeError('Invalid panel UI preference.');
        memory.set(key, value);
        try {
            const target = storage();
            if (target) { target.setItem(storageKey, String(value)); volatile.delete(key); }
            else volatile.add(key);
        } catch { volatile.add(key); /* Retain UI state for this page only. */ }
        return value;
    }
    return { read, set, toggle(key) {
        if (typeof definition(key)[1] !== 'boolean') throw new TypeError('Only boolean UI preferences can toggle.');
        return set(key, !read(key));
    }, snapshot: () => Object.freeze(Object.fromEntries(Object.keys(PANEL_UI_DEFINITIONS).map(key => [key, read(key)]))) };
}
const owner = createPanelUiState();
export const readPanelUi = key => owner.read(key);
export const setPanelUi = (key, value) => owner.set(key, value);
export const togglePanelUi = key => owner.toggle(key);
export const readPanelUiState = () => owner.snapshot();
