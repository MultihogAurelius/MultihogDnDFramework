/**
 * Shared Multihog agent connection setups (source / SQLite profile / sampler preset).
 * Used by Connections & Models "Apply to All". Combat API Override is intentionally excluded.
 */

/** Canonical snapshot field names shared by every agent-shaped connection. */
export const CONNECTION_SETUP_FIELD_KEYS = [
    'connectionSource',
    'connectionProfileId',
    'completionPresetId',

];

/**
 * @typedef {{
 *   key: string,
 *   label: string,
 *   settingsKeys: Record<string, string>,
 *   ui: {
 *     source: string,
 *     profile: string,
 *     preset: string,

 *     profileGroup: string,


 *   },
 * }} AgentConnectionSetupDef
 */

/** @type {AgentConnectionSetupDef[]} */
export const AGENT_CONNECTION_SETUPS = [
    {
        key: 'state_tracker',
        label: 'State Tracker',
        settingsKeys: {
            connectionSource: 'connectionSource',
            connectionProfileId: 'connectionProfileId',
            completionPresetId: 'completionPresetId',

        },
        ui: {
            source: '#rpg_tracker_connection_source',
            profile: '#rpg_tracker_connection_profile',
            preset: '#rpg_tracker_completion_preset',

            profileGroup: '#rpg_tracker_profile_group',


        },
    },
    {
        key: 'lorebook_agent',
        label: 'Lorebook Agent',
        settingsKeys: {
            connectionSource: 'routerConnectionSource',
            connectionProfileId: 'routerConnectionProfileId',
            completionPresetId: 'routerCompletionPresetId',

        },
        ui: {
            source: '#rpg_tracker_router_source',
            profile: '#rpg_tracker_router_connection_profile',
            preset: '#rpg_tracker_router_completion_preset',

            profileGroup: '#rpg_tracker_router_profile_group',


        },
    },
    {
        key: 'character_creation',
        label: 'Character Creation & Starting Modes',
        settingsKeys: {
            connectionSource: 'characterCreationConnectionSource',
            connectionProfileId: 'characterCreationConnectionProfileId',
            completionPresetId: 'characterCreationCompletionPresetId',

        },
        ui: {
            source: '#rt-character-creation-connection-source',
            profile: '#rt-character-creation-connection-profile',
            preset: '#rt-character-creation-completion-preset',

            profileGroup: '#rt-character-creation-profile-group',


        },
    },
    {
        key: 'adventure_companion',
        label: 'Adventure Companion',
        settingsKeys: {
            connectionSource: 'adventureCompanionConnectionSource',
            connectionProfileId: 'adventureCompanionConnectionProfileId',
            completionPresetId: 'adventureCompanionCompletionPresetId',

        },
        ui: {
            source: '#rpg_adventure_companion_connection_source',
            profile: '#rpg_adventure_companion_connection_profile',
            preset: '#rpg_adventure_companion_completion_preset',

            profileGroup: '#rpg_adventure_companion_profile_group',


        },
    },
    {
        key: 'game_system_wizard',
        label: 'Game System Wizard',
        settingsKeys: {
            connectionSource: 'gameSystemWizardConnectionSource',
            connectionProfileId: 'gameSystemWizardConnectionProfileId',
            completionPresetId: 'gameSystemWizardCompletionPresetId',

        },
        ui: {
            source: '#rpg_gs_wizard_connection_source',
            profile: '#rpg_gs_wizard_connection_profile',
            preset: '#rpg_gs_wizard_completion_preset',

            profileGroup: '#rpg_gs_wizard_profile_group',


        },
    },
    {
        key: 'map_architect',
        label: 'Map Architect',
        settingsKeys: {
            connectionSource: 'mapArchitectConnectionSource',
            connectionProfileId: 'mapArchitectConnectionProfileId',
            completionPresetId: 'mapArchitectCompletionPresetId',

        },
        ui: {
            source: '#rpg_map_architect_connection_source',
            profile: '#rpg_map_architect_connection_profile',
            preset: '#rpg_map_architect_completion_preset',

            profileGroup: '#rpg_map_architect_profile_group',


        },
    },
    {
        key: 'map_runtime',
        label: 'Map Updater',
        settingsKeys: {
            connectionSource: 'mapRuntimeConnectionSource',
            connectionProfileId: 'mapRuntimeConnectionProfileId',
            completionPresetId: 'mapRuntimeCompletionPresetId',

        },
        ui: {
            source: '#rpg_map_runtime_connection_source',
            profile: '#rpg_map_runtime_connection_profile',
            preset: '#rpg_map_runtime_completion_preset',

            profileGroup: '#rpg_map_runtime_profile_group',


        },
    },
    {
        key: 'map_evolution',
        label: 'Map Evolution',
        settingsKeys: {
            connectionSource: 'mapEvolutionConnectionSource',
            connectionProfileId: 'mapEvolutionConnectionProfileId',
            completionPresetId: 'mapEvolutionCompletionPresetId',

        },
        ui: {
            source: '#rpg_map_evolution_connection_source',
            profile: '#rpg_map_evolution_connection_profile',
            preset: '#rpg_map_evolution_completion_preset',

            profileGroup: '#rpg_map_evolution_profile_group',


        },
    },
    {
        key: 'world_progression',
        label: 'World Progression',
        settingsKeys: {
            connectionSource: 'worldConnectionSource',
            connectionProfileId: 'worldConnectionProfileId',
            completionPresetId: 'worldCompletionPresetId',

        },
        ui: {
            source: '#rpg_world_connection_source',
            profile: '#rpg_world_connection_profile',
            preset: '#rpg_world_completion_preset',

            profileGroup: '#rpg_world_profile_group',


        },
    },
    {
        key: 'portraits',
        label: 'Portrait Generation',
        settingsKeys: {
            connectionSource: 'portraitConnectionSource',
            connectionProfileId: 'portraitConnectionProfileId',
            completionPresetId: 'portraitCompletionPresetId',

        },
        ui: {
            source: '#rpg_portrait_connection_source',
            profile: '#rpg_portrait_connection_profile',
            preset: '#rpg_portrait_completion_preset',

            profileGroup: '#rpg_portrait_profile_group',


        },
    },
];

/** @param {string} key */
export function findAgentConnectionSetup(key) {
    return AGENT_CONNECTION_SETUPS.find((entry) => entry.key === key) || null;
}

/**
 * @param {Record<string, any>} settings
 * @param {string} key
 * @returns {Record<string, string>|null}
 */
export function readConnectionSetup(settings, key) {
    const def = findAgentConnectionSetup(key);
    if (!def || !settings) return null;
    /** @type {Record<string, string>} */
    const snapshot = {};
    for (const field of CONNECTION_SETUP_FIELD_KEYS) {
        const settingsKey = def.settingsKeys[field];
        const raw = settings[settingsKey];
        if (field === 'connectionSource') {
            snapshot[field] = String(raw || 'default');
        } else {
            snapshot[field] = String(raw ?? '');
        }
    }
    return snapshot;
}

/**
 * @param {Record<string, any>} settings
 * @param {string} key
 * @param {Record<string, string>} snapshot
 */
export function writeConnectionSetup(settings, key, snapshot) {
    const def = findAgentConnectionSetup(key);
    if (!def || !settings || !snapshot) return;
    for (const field of CONNECTION_SETUP_FIELD_KEYS) {
        const settingsKey = def.settingsKeys[field];
        if (field === 'connectionSource') {
            settings[settingsKey] = String(snapshot.connectionSource || 'default');
        } else {
            settings[settingsKey] = String(snapshot[field] ?? '');
        }
    }
}

/**
 * Copy one agent connection setup onto every Multihog agent slot.
 * Does not touch Combat API Override.
 *
 * @param {Record<string, any>} settings
 * @param {string} sourceKey
 * @returns {{ sourceKey: string, sourceLabel: string, appliedCount: number, targets: string[] }|null}
 */
export function applyConnectionSetupToAll(settings, sourceKey) {
    const source = findAgentConnectionSetup(sourceKey);
    const snapshot = readConnectionSetup(settings, sourceKey);
    if (!source || !snapshot || !['default', 'profile'].includes(snapshot.connectionSource)) return null;

    /** @type {string[]} */
    const targets = [];
    for (const def of AGENT_CONNECTION_SETUPS) {
        if (def.key === sourceKey) continue;
        writeConnectionSetup(settings, def.key, snapshot);
        targets.push(def.key);
    }

    return {
        sourceKey,
        sourceLabel: source.label,
        appliedCount: targets.length,
        targets,
    };
}
