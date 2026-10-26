import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { annotateEvolutionSitePresence, evolutionSiteId, evolutionIntervalHoursForSettings } from '../../public/scripts/extensions/multihog/map-evolution-lib.js';

const fail = (message, code = 'INVALID_EVOLUTION_SITE_INTENT', status = 400) => { throw new MultihogStateError(message, code, status); };
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Consistent, metadata-only scope inspection. No map bodies or whole configuration cross the wire. */
export function inspectEvolutionSitePreferences(repository, { chatId } = {}) {
    const database = repository.database, own = !database.isTransaction;
    if (own) database.exec('BEGIN');
    try {
        const mapped = repository.readCampaignMaps({ chatId });
        const global = repository.getStoredComponent('global', 'current', 'global-config');
        const config = repository.getStoredComponent('campaign', chatId, 'campaign-config');
        const map = repository.getStoredComponent('campaign', chatId, 'map');
        const scheduler = repository.getStoredComponent('campaign', chatId, 'scheduler');
        const scopeRevision = Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(mapped.scopeId)?.revision || 0);
        const annotated = annotateEvolutionSitePresence(mapped.sites, mapped.currentLocation);
        const snapshot = { chatId, scopeId: mapped.scopeId, chatRevision: mapped.chatRevision, scopeRevision,
            revisions: { global: global.revision, config: config.revision, map: map.revision, scheduler: scheduler.revision },
            sites: annotated.sites.map(site => ({ id: site.entryId, label: site.siteRoot, current: Boolean(site.current), bookRevision: site.bookRevision })),
            selectedIds: map.value.mapEvolutionSelectedSiteIds || [], intervals: scheduler.value.mapEvolutionIntervalHoursBySite || {},
            nextDueBySite: scheduler.value.mapEvolutionNextDueBySite || {},
            policy: { mapEvolutionIntervalHours: global.value.mapEvolutionIntervalHours ?? 8,
                mapEvolutionOnSiteIntervalHours: global.value.mapEvolutionOnSiteIntervalHours ?? 1,
                mapEvolutionOnSiteIntervalMinutes: global.value.mapEvolutionOnSiteIntervalMinutes ?? 0 } };
        const result = { ...snapshot, token: hash(snapshot) };
        if (own) database.exec('COMMIT');
        return result;
    } catch (error) { if (own) database.exec('ROLLBACK'); throw error; }
}

export function validateEvolutionSiteIntent(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(key => !['chatId', 'scopeId', 'expectedRevisions', 'inspectionToken', 'mutationId', 'operations'].includes(key))) fail('Only captured Evolution site intents are accepted.');
    if (typeof input.chatId !== 'string' || !input.chatId || typeof input.scopeId !== 'string' || !input.scopeId
        || typeof input.mutationId !== 'string' || !input.mutationId || input.mutationId.length > 128
        || !/^[a-f0-9]{64}$/.test(input.inspectionToken || '') || !input.expectedRevisions
        || Object.keys(input.expectedRevisions).some(key => !['global', 'config', 'map', 'scheduler'].includes(key))
        || !['global', 'config', 'map', 'scheduler'].every(key => Number.isSafeInteger(input.expectedRevisions[key]) && input.expectedRevisions[key] >= 0)) {
        fail('An inspected campaign, scope, revisions and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    if (!Array.isArray(input.operations) || !input.operations.length || input.operations.length > 128) fail('Supply one to 128 site operations.');
    for (const operation of input.operations) {
        if (!operation || typeof operation !== 'object' || Array.isArray(operation)) fail('Invalid site operation.');
        if (operation.type === 'select') {
            if (Object.keys(operation).some(key => !['type', 'ids'].includes(key)) || !Array.isArray(operation.ids) || operation.ids.length > 4096
                || operation.ids.some(id => !evolutionSiteId(id) || evolutionSiteId(id) !== id)
                || new Set(operation.ids).size !== operation.ids.length) fail('Selection requires distinct immutable mapped entry IDs.');
        } else if (operation.type === 'interval') {
            if (Object.keys(operation).some(key => !['type', 'id', 'hours'].includes(key)) || !evolutionSiteId(operation.id) || evolutionSiteId(operation.id) !== operation.id
                || (operation.hours !== null && (!Number.isSafeInteger(operation.hours) || operation.hours < 0 || operation.hours > 168))) fail('A mapped entry ID and zero to 168 hours, or null to inherit, are required.');
        } else if (operation.type === 'next-tick') {
            if (Object.keys(operation).some(key => !['type', 'minutes'].includes(key))
                || !Number.isSafeInteger(operation.minutes) || operation.minutes < -1) fail('Supply nonnegative due minutes or -1 to clear the override.');
            if (input.operations.length !== 1) fail('A next-tick intent cannot be mixed with site policy edits.');
        } else fail('Unknown Evolution site operation.');
    }
    return structuredClone(input);
}

/** Called inside the unified immediate transaction; only server-derived owning fields are written. */
export function prepareEvolutionSiteIntent(repository, input) {
    const inspection = inspectEvolutionSitePreferences(repository, { chatId: input.chatId });
    if (inspection.scopeId !== input.scopeId || inspection.token !== input.inspectionToken
        || Object.entries(inspection.revisions).some(([key, revision]) => input.expectedRevisions[key] !== revision)) {
        fail('The campaign sites or preferences changed. Reload before editing.', 'REVISION_CONFLICT', 409);
    }
    const ids = new Set(inspection.sites.map(site => site.id));
    if (input.operations[0].type === 'next-tick') {
        const minutes = input.operations[0].minutes;
        const due = structuredClone(inspection.nextDueBySite);
        if (minutes === -1) {
            for (const id of ids) delete due[id];
        } else {
            const hoursFor = evolutionIntervalHoursForSettings({ ...inspection.policy, mapEvolutionIntervalHoursBySite: inspection.intervals },
                inspection.sites.find(site => site.current)?.id || '');
            const eligible = inspection.sites.filter(site => hoursFor(site.id) > 0);
            if (!eligible.length) fail('No mapped sites are eligible for automatic ticks.', 'NO_ELIGIBLE_SITES', 409);
            for (const site of eligible) due[site.id] = minutes;
        }
        return [{ component: 'scheduler', expectedRevision: inspection.revisions.scheduler,
            operations: [{ type: 'set', path: 'mapEvolutionNextDueBySite', value: due }] }];
    }
    let selected = [...inspection.selectedIds], intervals = structuredClone(inspection.intervals);
    let selectionChanged = false, intervalChanged = false;
    for (const operation of input.operations) {
        const targets = operation.type === 'select' ? operation.ids : [operation.id];
        if (targets.some(id => !ids.has(id))) fail('A target is not a mapped site in this campaign.', 'ENTRY_SCOPE_CONFLICT', 409);
        if (operation.type === 'select') { selected = [...operation.ids]; selectionChanged = true; }
        else {
            if (operation.hours === null) delete intervals[operation.id]; else intervals[operation.id] = operation.hours;
            intervalChanged = true;
        }
    }
    return [
        ...(selectionChanged ? [{ component: 'map', expectedRevision: inspection.revisions.map,
            operations: [{ type: 'set', path: 'mapEvolutionSelectedSiteIds', value: selected }] }] : []),
        ...(intervalChanged ? [{ component: 'scheduler', expectedRevision: inspection.revisions.scheduler,
            operations: [{ type: 'set', path: 'mapEvolutionIntervalHoursBySite', value: intervals }] }] : []),
    ];
}
