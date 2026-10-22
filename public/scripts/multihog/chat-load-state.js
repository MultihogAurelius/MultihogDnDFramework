import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { stateAuthorityForKey } from './schema-registry.js';
import { LOCATION_IMAGE_CONTROL_FIELDS } from './location-image-controls.js';

/** Exactly the acknowledged fields consumed by chat-navigation UI. No writable projection. */
export const CHAT_LOAD_FIELDS = Object.freeze([
    "worldProgressionSkeletonFactions",
    "worldProgressionSkeletonLocations",
    "worldProgressionSkeletonConflicts",
    "worldProgressionSkeletonAtmosphereSummary",
    "worldProgressionSkeletonAtmosphereLookback",
    "worldProgressionSkeletonUseExisting",
    "worldProgressionSkeletonUseLorebooks",
    "worldProgressionSkeletonLorebookOnly",
    "worldProgressionExclusionList",
    "worldProgressionLocationsPerReport",
    "worldProgressionLocationRandomize",
    "mapEvolutionWorldReportLookback",
    "portraitGeneratorSource",
    "portraitSkipPromptDialog",
    "hideImageGenToasts",
    "portraitAutoGenerateParty",
    "portraitAutoGeneratePlayer",
    "portraitAutoGenerateEnemies",
    "portraitAutoGenerateNpcs",
    ...LOCATION_IMAGE_CONTROL_FIELDS,
    "npcPortraits",
    "showTotalInventoryValue",
    "inventoryWorthMode",
    "portraitConnectionSource",
    "portraitConnectionProfileId",
    "portraitCompletionPresetId",
    "worldConnectionSource",
    "worldConnectionProfileId",
    "worldCompletionPresetId",
    "gameSystemWizardConnectionSource",
    "gameSystemWizardConnectionProfileId",
    "gameSystemWizardCompletionPresetId",
    "worldProgressionInjectionPosition",
    "worldProgressionInjectionRole",
    "worldProgressionInjectionDepth",
    "worldProgressionLastFiredPeriodLabel",
    "worldProgressionIntervalHours",
    "currentMemo",
    "mapEvolutionLastFiredBySite",
    "mapEvolutionIntervalHours",
    "worldProgressionConsolidateEnabled",
    "worldProgressionConsolidateInterval",
    "lastDelta",
    "use24hTime",
    "useDdMmYyFormat"
]);

export function readAcknowledgedChatLoadState(chatId) {
    if (typeof chatId !== 'string' || !chatId) throw new TypeError('An immutable loaded chat ID is required.');
    const groups = new Map();
    for (const field of CHAT_LOAD_FIELDS) {
        const component = stateAuthorityForKey(field);
        if (!component || ['browser-ui', 'lore-scope', 'history'].includes(component)) throw new TypeError(`No readable component owns ${field}.`);
        if (!groups.has(component)) groups.set(component, []);
        groups.get(component).push(field);
    }
    const value = {};
    for (const [component, fields] of groups) {
        const view = readStateComponent(component, { chatId, fields });
        if (view.scopeId !== (component === 'global-config' ? 'current' : chatId)) {
            throw Object.assign(new Error('The requested campaign is not loaded.'), { code: 'CAMPAIGN_NOT_LOADED' });
        }
        Object.assign(value, view.value);
    }
    return Object.freeze(value);
}
