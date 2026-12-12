import { MultihogStateError } from './errors.js';
import { parseCoreInnerFields, readEntryFields, renderEntityFields, splitEmbeddedCore } from '../lorebooks/entity-fields.js';

const invalid = (message, code = 'INVALID_NPC_EDIT_INTENT', status = 400) => { throw new MultihogStateError(message, code, status); };

const profileKeys = ['species', 'body', 'worn equipment', 'personality', 'brief background', 'habits/behaviors', 'strengths', 'flaws'];

/** Recover complete profiles written to the start of the chronicle by older NPC editor saves. */
export function recoverNpcProfiles(content, fields) {
    const paragraphs = content.split(/\r?\n[\t ]*\r?\n/);
    let profile;
    let count = 0;
    for (const paragraph of paragraphs) {
        if (!/^Species:/i.test(paragraph.trimStart())) break;
        const candidate = parseCoreInnerFields(paragraph);
        if (candidate.length !== profileKeys.length
            || !candidate.every(({ key }, index) => key.toLowerCase() === profileKeys[index])) break;
        profile = candidate;
        count++;
    }
    if (!profile) return { content, fields, count };
    const recovered = new Map(fields.map(field => [field.key.toLowerCase(), field]));
    for (const field of profile) recovered.set(field.key.toLowerCase(), field);
    return { content: paragraphs.slice(count).join('\n\n').trimStart(), fields: [...recovered.values()], count };
}

export function splitNpcEditBody(body, existingFields) {
    const split = splitEmbeddedCore(body);
    if (!split.hasCore && !existingFields.length) return { content: body };
    if (!split.hasCore || !split.fields.length) {
        invalid('Keep the labeled NPC fields inside a [CORE] block before applying the edit.', 'INVALID_NPC_EDIT_BODY');
    }
    return { content: recoverNpcProfiles(split.content, []).content, fields: split.fields };
}

export function validateNpcEditIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)
        || Object.keys(intent).some(key => !['kind', 'entryId', 'entryRevision', 'bookRevision', 'scopeRevision', 'instructions'].includes(key))
        || intent.kind !== 'npc-entry-edit' || typeof intent.entryId !== 'string' || intent.entryId.length > 64 || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(intent.entryId)
        || ![intent.entryRevision, intent.bookRevision].every(value => Number.isSafeInteger(value) && value > 0)
        || !Number.isSafeInteger(intent.scopeRevision) || intent.scopeRevision < 0
        || typeof intent.instructions !== 'string' || !intent.instructions.trim() || intent.instructions.length > 32_000) invalid('NPC editing requires a compact ID, inspected revisions and bounded instructions.');
}

export function readScopedNpcEntry(database, chatId, entryId) {
    if (typeof entryId !== 'string' || entryId.length > 64 || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(entryId)) invalid('A compact NPC entry ID is required.');
    const configuration = database.prepare(`SELECT payload FROM multihog_components WHERE scope_type = 'campaign'
        AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = String(JSON.parse(configuration?.payload || '{}').lorebookScopeId || chatId);
    const row = database.prepare(`SELECT e.*, b.name AS book, b.revision AS book_revision FROM entries e
        JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
        WHERE s.scope_id = ? AND e.public_id = ?`).get(scopeId, entryId);
    if (!row || row.category !== 'NPC') invalid('The NPC entry is not in this campaign scope.', 'NPC_ENTRY_UNAVAILABLE', 404);
    const keys = database.prepare('SELECT value FROM entry_keywords WHERE entry_id = ? AND kind = 0 ORDER BY ordinal').all(row.id).map(item => item.value);
    const fields = readEntryFields(database, row.id);
    return { scopeId, scopeRevision: Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0),
        entry: { id: row.public_id, label: row.label, content: row.content, fields, renderedCore: renderEntityFields(fields), keys,
            revision: Number(row.revision), bookId: Number(row.lorebook_id), book: row.book, bookRevision: Number(row.book_revision) } };
}

export function buildNpcEditPayload(intent, values, main, { database, chatId, inputRevisions }) {
    validateNpcEditIntent(intent);
    const snapshot = readScopedNpcEntry(database, chatId, intent.entryId);
    if (snapshot.entry.revision !== intent.entryRevision || snapshot.entry.bookRevision !== intent.bookRevision
        || snapshot.scopeRevision !== intent.scopeRevision) invalid('NPC lore changed. Reopen the editor.', 'REVISION_CONFLICT', 409);
    const { fields, content } = recoverNpcProfiles(snapshot.entry.content, snapshot.entry.fields);
    const core = fields.length ? `[CORE]\n${fields.map(({ key, value }) => `${key}: ${value}`).join('\n')}\n[/CORE]` : '';
    const combinedBody = [core, content.trim()].filter(Boolean).join('\n\n');
    if (!combinedBody.trim() || combinedBody.length > 64_000) invalid('The NPC entry is empty or exceeds its editing limit.');
    inputRevisions.npcEntry = { id: snapshot.entry.id, revision: snapshot.entry.revision, bookId: snapshot.entry.bookId,
        bookRevision: snapshot.entry.bookRevision, scopeId: snapshot.scopeId, scopeRevision: snapshot.scopeRevision };
    return { messages: [
        { role: 'system', content: 'You are a character editor for a roleplay lorebook system. Apply only the requested changes to the existing NPC entry. Preserve the full entry structure, section headers and all unrelated details. If the entry contains a [CORE] block, retain both tags and keep every labeled card field inside that single block. Outside the block, include only narrative chronicle text, without repeating the profile. Output the entire revised entry only, without preamble, commentary, Markdown fences or template macros.' },
        { role: 'user', content: `NPC: ${snapshot.entry.label}\nCURRENT NPC ENTRY:\n${combinedBody}\n\nREQUESTED CHANGES:\n${intent.instructions}\n\nOutput the full revised entry now.` },
    ], tools: [], policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true, resultContract: 'biography-v1', edited: true } };
}
