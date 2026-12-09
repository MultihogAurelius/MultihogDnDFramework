import { MultihogStateError } from './errors.js';
import { readStoredMap } from '../lorebooks/map-store.js';
import { formatEntityBody, readEntryFields } from '../lorebooks/entity-fields.js';
import { findLatestDungeonLocation, normalizeDungeonLabel, normalizeMapSiteKind } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { findMostRecentNarratorMessage, narrativeMentionsNpcName, stripCyoaChoiceBlocks }
    from '../../public/scripts/extensions/multihog/src/state/present-now.js';
import { cleanMessageContent } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { DEFAULT_ROUTER_INCLUDE_HIDDEN } from '../../public/scripts/extensions/multihog/src/state/defaults.js';

function campaignRead(repository, chatId, read) {
    const database = repository.database, ownTransaction = !database.isTransaction;
    if (ownTransaction) database.exec('BEGIN');
    try {
        const chat = database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(String(chatId || ''));
        if (!chat) throw new MultihogStateError('An existing campaign is required.', 'CHAT_NOT_FOUND', 404);
        const scopeId = repository.getStoredComponent('campaign', chatId, 'campaign-config').value.lorebookScopeId || chatId;
        const result = { chatId, scopeId, chatRevision: Number(chat.revision), ...read(database, scopeId) };
        if (ownTransaction) database.exec('COMMIT');
        return result;
    } catch (error) { if (ownTransaction) database.exec('ROLLBACK'); throw error; }
}

/** Only attached mapped LOC bodies cross the wire, never complete book snapshots. */
export function readCampaignMaps(repository, { chatId } = {}) {
    return campaignRead(repository, chatId, (database, scopeId) => {
        const rows = database.prepare(`SELECT e.id AS row_id, e.public_id, e.uid, e.label, b.name, b.revision
            FROM map_sites m JOIN entries e ON e.id = m.entry_id JOIN lorebooks b ON b.id = e.lorebook_id
            JOIN scope_books s ON s.lorebook_id = b.id
            WHERE s.scope_id = ? AND e.category = 'LOC'
            AND coalesce(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') != 'true' ORDER BY e.id`).all(scopeId);
        const sites = [], seenRoots = new Set();
        for (const row of rows) {
            const stored = readStoredMap(database, row.row_id);
            if (!stored?.document) continue;
            const siteRoot = stored.document.site || row.label;
            const key = normalizeDungeonLabel(siteRoot);
            if (seenRoots.has(key)) throw new MultihogStateError(`Ambiguous mapped site "${siteRoot}" in this campaign. Select or rename its record explicitly.`, 'AMBIGUOUS_SITE', 409);
            seenRoots.add(key);
            sites.push({
                uid: String(row.uid),
                entryId: row.public_id,
                siteRoot,
                kind: normalizeMapSiteKind(stored.document.kind),
                document: stored.document,
                bookName: row.name,
                bookRevision: Number(row.revision),
            });
        }
        let currentLocation = '';
        for (const row of database.prepare('SELECT payload_json FROM chat_messages WHERE chat_id = ? ORDER BY ordinal DESC').iterate(chatId)) {
            currentLocation = findLatestDungeonLocation([JSON.parse(row.payload_json)]);
            if (currentLocation) break;
        }
        return { sites, currentLocation };
    });
}

/** Name-only UI presence from committed narrator text; inactive nonmatching bodies are never fetched. */
export function readPresentSceneNpcs(repository, { chatId } = {}) {
    return campaignRead(repository, chatId, (database, scopeId) => {
        const config = repository.getStoredComponent('global', 'current', 'global-config').value;
        const includeHidden = (config.routerIncludeHidden ?? DEFAULT_ROUTER_INCLUDE_HIDDEN) === true;
        let narrator = null;
        for (const row of database.prepare('SELECT payload_json FROM chat_messages WHERE chat_id = ? ORDER BY ordinal DESC').iterate(chatId)) {
            narrator = findMostRecentNarratorMessage([JSON.parse(row.payload_json)], { includeHidden });
            if (narrator) break;
        }
        if (!narrator) return { entries: [] };
        const stripped = stripCyoaChoiceBlocks(narrator.mes || narrator.content || '');
        const text = cleanMessageContent({ ...narrator, mes: stripped, content: stripped });
        if (!text || text.startsWith('[Summary') || text.startsWith('(Summary') || text.includes('Summary of past events:')) return { entries: [] };
        const scope = database.prepare('SELECT state_json FROM scope_state WHERE scope_id = ?').get(scopeId);
        const record = (scope ? JSON.parse(scope.state_json) : {}).routerLog?.[0]?.record;
        const recent = new Set((Array.isArray(record) ? record : []).map(String).filter(value => !/\(updated\)/i.test(value))
            .map(value => value.replace(/\s*\(.*\)\s*$/g, '').trim()).filter(id => id.startsWith('NPC:')));
        const candidates = database.prepare(`SELECT e.public_id AS id, e.label FROM entries e
            JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ? AND e.category = 'NPC'
            AND coalesce(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') != 'true' ORDER BY e.id`).all(scopeId);
        const body = database.prepare('SELECT id, content FROM entries WHERE public_id = ?');
        const entries = [], seenLabels = new Set();
        for (const row of candidates) {
            const label = row.label.replace(/^\[.*?\]\s*/i, '').trim();
            const labelKey = label.replace(/\s*\(.*?\)/g, '').trim().toLowerCase();
            if (!label || seenLabels.has(labelKey) || !narrativeMentionsNpcName(text, label, { requireFullName: recent.has(row.id) })) continue;
            seenLabels.add(labelKey);
            const entryRow = body.get(row.id);
            entries.push({ id: row.id, label, content: formatEntityBody(readEntryFields(database, entryRow.id), entryRow.content) });
        }
        return { entries };
    });
}
