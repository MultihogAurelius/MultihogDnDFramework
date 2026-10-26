import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { MAP_EVOLUTION_TICK_SCOPES } from '../extensions/multihog/map-evolution-lib.js';

const fields = {
    'global-config': ['mapEvolutionEnabled', 'mapEvolutionIntervalHours', 'mapEvolutionOnSiteIntervalHours', 'mapEvolutionOnSiteIntervalMinutes'],
    scheduler: ['mapEvolutionTickScope', 'mapEvolutionTickCount', 'mapEvolutionTickRandomize', 'mapEvolutionLastFiredBySite', 'mapEvolutionNextDueBySite'],
};
const emptyMap = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
function valid(key, value) {
    if (key === 'mapEvolutionEnabled' || key === 'mapEvolutionTickRandomize') return typeof value === 'boolean';
    if (key === 'mapEvolutionTickScope') return MAP_EVOLUTION_TICK_SCOPES.includes(value);
    if (['mapEvolutionLastFiredBySite', 'mapEvolutionNextDueBySite'].includes(key)) return emptyMap(value);
    const bounds = { mapEvolutionIntervalHours: [1, 168], mapEvolutionOnSiteIntervalHours: [0, 168],
        mapEvolutionOnSiteIntervalMinutes: [0, 59], mapEvolutionTickCount: [0, 50] }[key];
    return bounds && Number.isSafeInteger(value) && value >= bounds[0] && value <= bounds[1];
}
export const EVOLUTION_PREFERENCE_SCHEMA = Object.freeze({ label: 'Evolution', fields, valid,
    validGroup: (_component, keys) => !keys.some(key => ['mapEvolutionLastFiredBySite', 'mapEvolutionNextDueBySite'].includes(key))
        || ['mapEvolutionLastFiredBySite', 'mapEvolutionNextDueBySite'].every(key => keys.includes(key)),
    matches: (actual, expected, key) => ['mapEvolutionLastFiredBySite', 'mapEvolutionNextDueBySite'].includes(key) ? emptyMap(actual) && emptyMap(expected) : Object.is(actual, expected) });

export function readEvolutionPanelState({ identity = getChatIdentity, read = readStateComponent } = {}) {
    const target = identity();
    const result = { ...read('global-config', { fields: fields['global-config'] }).value };
    if (target.state !== 'loaded' || !target.chatId) return { ...result, currentMemo: '', available: false };
    for (const [component, selected] of [['scheduler', [...fields.scheduler, 'mapEvolutionIntervalHoursBySite', 'mapEvolutionLastSiteId', 'use24hTime', 'useDdMmYyFormat']], ['tracker', ['currentMemo']]]) {
        const view = read(component, { chatId: target.chatId, fields: selected });
        if (view.scopeId !== target.chatId) throw new Error('The Map Evolution campaign is not loaded.');
        Object.assign(result, view.value);
    }
    return { ...result, available: true };
}

export function createEvolutionPanelEditor(component, options = {}) {
    return createOwnedPreferenceEditor(component, EVOLUTION_PREFERENCE_SCHEMA, options);
}
