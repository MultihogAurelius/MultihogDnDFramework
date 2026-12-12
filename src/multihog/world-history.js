import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { hasStoredMap } from '../lorebooks/map-store.js';

export const WORLD_HISTORY_COMPONENTS = Object.freeze(['campaign-config', 'scheduler', 'map']);
export const worldHistoryToken = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Inspect explicit entry metadata inside immutable scope associations, never book names. */
export function inspectWorldHistory(repository, lore, { chatId, includeSkeleton = true, skeletonOnly = false }) {
    if (typeof chatId !== 'string' || !chatId || typeof includeSkeleton !== 'boolean'
        || typeof skeletonOnly !== 'boolean' || (skeletonOnly && !includeSkeleton)) {
        throw new MultihogStateError('An immutable chat ID and boolean skeleton choice are required.', 'INVALID_WORLD_HISTORY_REQUEST', 400);
    }
    if (!repository.database.prepare('SELECT 1 FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId)) {
        throw new MultihogStateError('Load an existing campaign before editing.', 'CHAT_NOT_FOUND', 404);
    }
    const documents = Object.fromEntries(WORLD_HISTORY_COMPONENTS.map(component =>
        [component, repository.getComponent('campaign', chatId, component)]));
    const scopeId = String(documents['campaign-config'].value.lorebookScopeId || chatId);
    const rows = repository.database.prepare(`SELECT e.id, e.public_id, e.extra_json, b.name, b.revision,
        (SELECT count(*) FROM scope_books other WHERE other.lorebook_id = b.id) AS scope_count
        FROM entries e JOIN lorebooks b ON b.id = e.lorebook_id
        JOIN scope_books s ON s.lorebook_id = b.id WHERE s.scope_id = ? ORDER BY e.id`).all(scopeId);
    const targets = rows.flatMap(row => {
        const extensions = JSON.parse(row.extra_json).extensions || {};
        const kind = extensions.rpgSkeleton === true ? 'skeleton'
            : extensions.rpgWorldProgression && typeof extensions.rpgWorldProgression === 'object'
                && !Array.isArray(extensions.rpgWorldProgression) ? 'report' : null;
        if (!kind || (kind === 'skeleton' && !includeSkeleton) || (skeletonOnly && kind !== 'skeleton')) return [];
        if (Number(row.scope_count) !== 1) throw new MultihogStateError(
            'A selected World/Skeleton book is shared with another campaign. Separate its ownership before purging.',
            'SHARED_LOREBOOK_CONFLICT', 409);
        if (skeletonOnly && hasStoredMap(repository.database, row.id)) throw new MultihogStateError(
            'Remove the private map before deleting its skeleton location.', 'MAP_DETACH_REQUIRED', 409);
        return [{ id: row.public_id, book: row.name, revision: Number(row.revision), kind }];
    });
    const snapshot = { chatId, scopeId, includeSkeleton, ...(skeletonOnly ? { skeletonOnly } : {}),
        expectedRevisions: Object.fromEntries(Object.entries(documents).map(([name, document]) => [name, document.revision])),
        expectedScopeRevision: lore.getScopeState(scopeId).revision,
        expectedBookRevisions: Object.fromEntries(targets.map(row => [row.book, row.revision])),
        entryIds: targets.map(row => row.id),
        worldCleared: targets.filter(row => row.kind === 'report').length,
        skeletonCleared: targets.filter(row => row.kind === 'skeleton').length };
    return { ...snapshot, token: worldHistoryToken(snapshot) };
}

export function prepareWorldHistoryPurge(repository, lore, inspection) {
    const scope = lore.getScopeState(inspection.scopeId);
    const removed = new Set(inspection.entryIds);
    const state = { ...scope.value };
    for (const key of ['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys']) {
        state[key] = (state[key] || []).filter(id => !removed.has(id));
    }
    return {
        loreWrite: { scopeId: inspection.scopeId, expectedScopeRevision: inspection.expectedScopeRevision,
            expectedBookRevisions: inspection.expectedBookRevisions,
            operations: inspection.entryIds.map(id => ({ op: 'delete', id })), scopeState: state },
        componentWrites: inspection.skeletonOnly ? [] : [
            { component: 'scheduler', expectedRevision: inspection.expectedRevisions.scheduler, operations: [
                { type: 'set', path: 'worldProgressionLastFiredAtMinutes', value: -1 },
                { type: 'set', path: 'worldProgressionLastFiredPeriodLabel', value: '' },
                { type: 'set', path: 'worldProgressionLocationLastAdvanced', value: {} },
            ] },
            { component: 'map', expectedRevision: inspection.expectedRevisions.map, operations: [
                { type: 'set', path: 'mapEvolutionWorldReportApplications', value: {} },
                ...(inspection.includeSkeleton ? [{ type: 'set', path: 'worldProgressionSkeletonAtmosphereSummary', value: '' }] : []),
            ] },
        ],
    };
}
