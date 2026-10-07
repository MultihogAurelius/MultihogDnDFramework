import { extractCurrentTimeStr, formatInWorldTime, parseInWorldTime, replaceMemoCurrentTime }
    from '../../public/scripts/extensions/multihog/memo-processor.js';
import { extractDungeonMapSection, stripDungeonMapSection, parseDungeonMapDocument,
    DUNGEON_MAP_EXTENSION_KEY, DUNGEON_MAP_OPERATION_IDS_KEY }
    from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { appendEvolutionBacklogEntry, appendEvolutionThreads, clearEvolutionHistoryForSite,
    summarizeEvolutionDigest, threadsFromMapTransaction }
    from '../../public/scripts/extensions/multihog/map-evolution-lib.js';
import { prepareDungeonMapTransaction } from './dungeon-map-context.js';
import { MultihogStateError } from './errors.js';

export const EVOLUTION_SANDBOX_COMPONENTS = Object.freeze(['tracker', 'map', 'scheduler', 'campaign-config']);

function invalid(message, code = 'INVALID_SANDBOX_COMMAND', status = 400) {
    throw new MultihogStateError(message, code, status);
}

/** Prepare deterministic Testing Ground edits inside the caller's unified transaction. */
export function prepareEvolutionSandbox(repository, lore, { chatId, command, siteId, expectedBookRevision }) {
    if (!command || typeof command !== 'object' || Array.isArray(command)) invalid('A sandbox command is required.');
    const documents = Object.fromEntries(EVOLUTION_SANDBOX_COMPONENTS.map(component =>
        [component, repository.getComponent('campaign', chatId, component)]));
    const memo = String(documents.tracker.value.currentMemo || '');
    const block = memo.match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1] || '';
    const timeLabel = extractCurrentTimeStr(block);
    const current = parseInWorldTime(timeLabel);
    const writes = [];
    const set = (component, path, value) => {
        let write = writes.find(write => write.component === component);
        if (!write) writes.push(write = { component, expectedRevision: documents[component].revision, operations: [] });
        write.operations.push({ type: 'set', path, value });
    };
    if (['set-time', 'advance-time'].includes(command.type)) {
        let minutes;
        if (command.type === 'set-time') {
            if (Object.keys(command).some(key => !['type', 'timeLabel'].includes(key)) || typeof command.timeLabel !== 'string'
                || command.timeLabel.length > 200) invalid('Only an in-world time label is accepted.');
            minutes = parseInWorldTime(command.timeLabel.trim());
        } else {
            if (Object.keys(command).some(key => !['type', 'minutes'].includes(key))
                || !Number.isSafeInteger(command.minutes) || command.minutes === 0
                || Math.abs(command.minutes) > 52560000) invalid('Advance time by a bounded non-zero number of minutes.');
            if (!Number.isFinite(current) || current < 0) invalid('The campaign has no parseable time.', 'MAP_TIME_REQUIRED', 409);
            minutes = Math.max(0, current + command.minutes);
        }
        if (!Number.isSafeInteger(minutes) || minutes < 0) invalid('The supplied campaign time cannot be parsed.');
        const formatted = formatInWorldTime(minutes);
        set('tracker', 'currentMemo', replaceMemoCurrentTime(memo, formatted));
        return { componentWrites: writes, result: { timeLabel: formatted, minutes } };
    }
    if (!['map-transaction', 'clear-memory', 'detach-map'].includes(command.type)) invalid('Unknown map command.');
    if (Object.keys(command).some(key => !['type', ...(command.type === 'map-transaction' ? ['transaction'] : [])].includes(key))) {
        invalid('Unexpected Testing Ground command field.');
    }
    if (!/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(String(siteId || ''))
        || !Number.isInteger(expectedBookRevision) || expectedBookRevision < 1) {
        invalid('A compact map ID and inspected book revision are required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    const scopeId = String(documents['campaign-config'].value.lorebookScopeId || chatId);
    const row = repository.database.prepare(`SELECT e.uid, e.content, b.name, b.revision FROM entries e
        JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
        WHERE e.public_id = ? AND s.scope_id = ?`).get(siteId, scopeId);
    if (!row) invalid('The mapped entry is outside this campaign.', 'MAP_SCOPE_CONFLICT', 409);
    if (Number(row.revision) !== expectedBookRevision) invalid('The mapped book changed. Reload before editing.', 'REVISION_CONFLICT', 409);
    const state = documents.map.value;
    if (command.type === 'detach-map') {
        if (!extractDungeonMapSection(row.content)) invalid('The selected entry has no map.', 'MAP_CONTEXT_CHANGED', 409);
        for (const [component, fields] of Object.entries({ map: ['mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite',
            'mapEvolutionWorldReportApplications'], scheduler: ['mapEvolutionLastFiredBySite', 'mapEvolutionIntervalHoursBySite'] })) {
            for (const path of fields) {
                const value = { ...(documents[component].value[path] || {}) };
                delete value[siteId];
                set(component, path, value);
            }
        }
        set('map', 'mapEvolutionSelectedSiteIds', (state.mapEvolutionSelectedSiteIds || []).filter(id => id !== siteId));
        if (documents.scheduler.value.mapEvolutionLastSiteId === siteId) set('scheduler', 'mapEvolutionLastSiteId', '');
        return { componentWrites: writes, loreWrite: { scopeId, expectedBookRevisions: { [row.name]: expectedBookRevision },
            expectedScopeRevision: lore.getScopeState(scopeId).revision, operations: [
                { op: 'replace', id: siteId, content: stripDungeonMapSection(row.content) },
                { op: 'patch', id: siteId, disabled: false,
                    removeExtensions: [DUNGEON_MAP_EXTENSION_KEY, DUNGEON_MAP_OPERATION_IDS_KEY] },
            ] }, result: { entryId: siteId, bookName: row.name, mapRemoved: true } };
    }
    const parsed = parseDungeonMapDocument(extractDungeonMapSection(row.content));
    if (!parsed.document) invalid('The selected entry has no valid map.', 'MAP_CONTEXT_CHANGED', 409);
    const siteRoot = parsed.document.site;
    if (command.type === 'clear-memory') {
        const cleared = clearEvolutionHistoryForSite({ backlogBySite: state.mapEvolutionBacklogBySite,
            threadsBySite: state.mapEvolutionThreadsBySite, reportApplicationsBySite: state.mapEvolutionWorldReportApplications }, siteId);
        set('map', 'mapEvolutionBacklogBySite', cleared.backlogBySite);
        set('map', 'mapEvolutionThreadsBySite', cleared.threadsBySite);
        set('map', 'mapEvolutionWorldReportApplications', cleared.reportApplicationsBySite);
        return { componentWrites: writes, result: { siteRoot } };
    }
    const prepared = prepareDungeonMapTransaction({ lore, context: { bookName: row.name, bookRevision: expectedBookRevision,
        uid: String(row.uid), entryId: siteId, siteRoot }, transaction: command.transaction, currentTime: timeLabel });
    if (!prepared.ok) invalid(prepared.errors?.[0]?.hint || 'Invalid sandbox map transaction.', 'MAP_TRANSACTION_INVALID', 400);
    if (!prepared.alreadyApplied) {
        set('map', 'mapEvolutionThreadsBySite', appendEvolutionThreads(state.mapEvolutionThreadsBySite, siteId,
            threadsFromMapTransaction(command.transaction, { at: timeLabel, createdAssets: prepared.createdAssets || [] })));
        const summary = summarizeEvolutionDigest(siteRoot, command.transaction);
        if (summary) set('map', 'mapEvolutionBacklogBySite', appendEvolutionBacklogEntry(state.mapEvolutionBacklogBySite,
            siteId, { kind: 'commit', at: timeLabel, elapsedMinutes: -1, operationId: prepared.operationId, summary }));
    }
    // Only the map payload and transaction ledger are owned; never restore a whole book or extension object.
    const patched = prepared.operations?.find(operation => operation.op === 'patch');
    if (patched) patched.extensions = { [DUNGEON_MAP_OPERATION_IDS_KEY]: patched.extensions[DUNGEON_MAP_OPERATION_IDS_KEY] };
    return { componentWrites: writes, loreWrite: prepared.operations?.length ? {
        scopeId, operations: prepared.operations, expectedBookRevisions: prepared.expectedBookRevisions,
        expectedScopeRevision: lore.getScopeState(scopeId).revision,
    } : null, result: { siteRoot, alreadyApplied: prepared.alreadyApplied, createdAssets: prepared.createdAssets || [] } };
}
