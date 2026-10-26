import { extractCurrentTimeStr, parseInWorldTime, replaceMemoCurrentTime }
    from '../../public/scripts/extensions/multihog/memo-processor.js';
import { formatCampaignTime } from './campaign-time.js';
import { extractDungeonMapSection, stripDungeonMapSection, parseDungeonMapDocument,
    parseEditableDungeonMapJson, replaceDungeonMapSection, serializeDungeonMapDocument,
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

/** Inspect one canonical map, never a name-selected book or browser settings projection. */
export function inspectEditableMap(repository, { chatId, siteId } = {}) {
    const database = repository.database;
    const ownTransaction = !database.isTransaction;
    if (ownTransaction) database.exec('BEGIN');
    try {
        if (!database.prepare('SELECT 1 FROM chats WHERE id = ? AND deleted_at IS NULL').get(String(chatId || ''))) {
            invalid('Load an existing campaign before editing.', 'CHAT_NOT_FOUND', 404);
        }
        if (!/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(String(siteId || ''))) invalid('A compact mapped entry ID is required.');
        const scopeId = repository.getComponent('campaign', chatId, 'campaign-config').value.lorebookScopeId || chatId;
        const row = database.prepare(`SELECT e.content, b.revision FROM entries e
            JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
            WHERE e.public_id = ? AND e.category = 'LOC' AND s.scope_id = ?`).get(siteId, scopeId);
        if (!row) invalid('The mapped location is outside this campaign.', 'MAP_SCOPE_CONFLICT', 409);
        const body = extractDungeonMapSection(row.content);
        const parsed = body && parseDungeonMapDocument(body);
        if (!parsed?.document) invalid('The selected entry has no valid map.', 'MAP_CONTEXT_CHANGED', 409);
        const result = { chatId, scopeId, siteId, bookRevision: Number(row.revision), document: parsed.document,
            expectedRevisions: Object.fromEntries(EVOLUTION_SANDBOX_COMPONENTS.map(component =>
                [component, repository.getComponent('campaign', chatId, component).revision])) };
        if (ownTransaction) database.exec('COMMIT');
        return result;
    } catch (error) {
        if (ownTransaction) database.exec('ROLLBACK');
        throw error;
    }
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
        const formatted = formatCampaignTime(repository.database, chatId, minutes);
        set('tracker', 'currentMemo', replaceMemoCurrentTime(memo, formatted));
        return { componentWrites: writes, result: { timeLabel: formatted, minutes } };
    }
    if (!['map-transaction', 'clear-memory', 'detach-map', 'replace-map'].includes(command.type)) invalid('Unknown map command.');
    const payloadFields = command.type === 'map-transaction' ? ['transaction'] : command.type === 'replace-map' ? ['document'] : [];
    if (Object.keys(command).some(key => !['type', ...payloadFields].includes(key))) {
        invalid('Unexpected Testing Ground command field.');
    }
    if (!/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(String(siteId || ''))
        || !Number.isInteger(expectedBookRevision) || expectedBookRevision < 1) {
        invalid('A compact map ID and inspected book revision are required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    const scopeId = String(documents['campaign-config'].value.lorebookScopeId || chatId);
    const row = repository.database.prepare(`SELECT e.uid, e.category, e.content, b.name, b.revision FROM entries e
        JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
        WHERE e.public_id = ? AND s.scope_id = ?`).get(siteId, scopeId);
    if (!row) invalid('The mapped entry is outside this campaign.', 'MAP_SCOPE_CONFLICT', 409);
    if (Number(row.revision) !== expectedBookRevision) invalid('The mapped book changed. Reload before editing.', 'REVISION_CONFLICT', 409);
    const state = documents.map.value;
    if (command.type === 'detach-map') {
        if (!extractDungeonMapSection(row.content)) invalid('The selected entry has no map.', 'MAP_CONTEXT_CHANGED', 409);
        for (const [component, fields] of Object.entries({ map: ['mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite',
            'mapEvolutionWorldReportApplications'], scheduler: ['mapEvolutionLastFiredBySite', 'mapEvolutionIntervalHoursBySite', 'mapEvolutionNextDueBySite'] })) {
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
    const mapBody = extractDungeonMapSection(row.content);
    if (command.type === 'replace-map' && !mapBody) invalid('The selected entry no longer has a map.', 'MAP_CONTEXT_CHANGED', 409);
    const parsed = parseDungeonMapDocument(mapBody);
    if (!parsed.document) invalid('The selected entry has no valid map.', 'MAP_CONTEXT_CHANGED', 409);
    const siteRoot = parsed.document.site;
    if (command.type === 'replace-map') {
        if (row.category !== 'LOC' || !command.document || typeof command.document !== 'object' || Array.isArray(command.document)) {
            invalid('A mapped location and one map document are required.');
        }
        const serialized = JSON.stringify(command.document);
        if (Buffer.byteLength(serialized, 'utf8') > 1024 * 1024) invalid('The edited map exceeds the 1 MB limit.');
        const edited = parseEditableDungeonMapJson(serialized, siteRoot);
        if (!edited.ok) invalid(edited.errors.join(' '), 'MAP_DOCUMENT_INVALID');
        for (const field of ['hostSite', 'hostBrief']) {
            if (String(command.document[field] || '').trim() !== String(parsed.document[field] || '').trim()) {
                invalid('hostSite/hostBrief are runtime-owned and cannot be changed in the manual editor.', 'MAP_HOST_READ_ONLY');
            }
        }
        return { componentWrites: [], loreWrite: { scopeId, expectedBookRevisions: { [row.name]: expectedBookRevision },
            expectedScopeRevision: lore.getScopeState(scopeId).revision, operations: [
                { op: 'replace', id: siteId, content: replaceDungeonMapSection(row.content, serializeDungeonMapDocument(edited.document)) },
                { op: 'patch', id: siteId, disabled: true },
            ] }, result: { entryId: siteId, siteRoot, mapReplaced: true } };
    }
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
