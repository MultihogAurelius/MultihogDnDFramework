import { MultihogStateError } from './errors.js';
import { listScopedMappedDocuments } from '../../public/scripts/extensions/multihog/src/state/scoped-map-context.js';
import { findLatestDungeonLocation } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { findMostRecentNarratorMessage, narrativeMentionsNpcName, stripCyoaChoiceBlocks }
    from '../../public/scripts/extensions/multihog/src/state/present-now.js';
import { cleanMessageContent } from '../../public/scripts/extensions/multihog/memo-processor.js';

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
        const rows = database.prepare(`SELECT e.public_id, e.uid, e.label, e.content, b.name, b.revision
            FROM entries e JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
            WHERE s.scope_id = ? AND e.category = 'LOC' AND e.content LIKE '%[MAP]%'
            AND coalesce(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') != 'true' ORDER BY e.id`).all(scopeId);
        const books = Object.create(null), revisions = new Map();
        for (const row of rows) {
            books[row.name] ||= { entries: {} };
            books[row.name].entries[row.uid] = { uid: row.uid, comment: row.label, content: row.content,
                extensions: { multihogStableId: row.public_id, rpgCategory: 'LOC' } };
            revisions.set(row.name, Number(row.revision));
        }
        const sites = listScopedMappedDocuments(books).map(site => ({ ...site, bookRevision: revisions.get(site.bookName) }));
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
        let narrator = null;
        for (const row of database.prepare('SELECT payload_json FROM chat_messages WHERE chat_id = ? ORDER BY ordinal DESC').iterate(chatId)) {
            narrator = findMostRecentNarratorMessage([JSON.parse(row.payload_json)], { includeHidden: config.routerIncludeHidden === true });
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
        const body = database.prepare('SELECT content FROM entries WHERE public_id = ?');
        const entries = [], seenLabels = new Set();
        for (const row of candidates) {
            const label = row.label.replace(/^\[.*?\]\s*/i, '').trim();
            const labelKey = label.replace(/\s*\(.*?\)/g, '').trim().toLowerCase();
            if (!label || seenLabels.has(labelKey) || !narrativeMentionsNpcName(text, label, { requireFullName: recent.has(row.id) })) continue;
            seenLabels.add(labelKey);
            entries.push({ id: row.id, label, content: body.get(row.id).content.trim() });
        }
        return { entries };
    });
}
