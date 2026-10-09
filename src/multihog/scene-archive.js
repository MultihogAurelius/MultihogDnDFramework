import { MultihogStateError } from './errors.js';
import { cleanMessageContent } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { collectUtilityOutput } from './utility-model-output.js';

/** Freeze authoritative messages and an exclusively scoped destination, never a browser snapshot. */
export function composeSceneArchivePlan(database, chatId, scopeId, intent, messages) {
    const selected = messages.filter(message => !message.is_system && typeof message.mes === 'string' && message.mes.trim()).slice(-5);
    if (!selected.length) throw new MultihogStateError('There is no committed narrative to archive.', 'SCENE_ARCHIVE_EMPTY', 400);
    const books = database.prepare(`SELECT b.id, b.name, b.revision,
        (SELECT count(*) FROM scope_books other WHERE other.lorebook_id = b.id) AS scope_count
        FROM lorebooks b JOIN scope_books s ON s.lorebook_id = b.id WHERE s.scope_id = ?
        AND json_extract(b.metadata_json, '$.extensions.multihog.sceneArchive') = 1`).all(scopeId);
    if (books.length > 1 || (books[0] && Number(books[0].scope_count) !== 1)) {
        throw new MultihogStateError('Scene archive destination is ambiguous or shared.', 'SCENE_ARCHIVE_DESTINATION_CONFLICT', 409);
    }
    let book = books[0];
    if (!book) {
        let name = 'World Chronicle', index = 1;
        while (database.prepare('SELECT 1 FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name)) name = `World Chronicle (${++index})`;
        book = { id: null, name, revision: 0 };
    }
    const narrative = selected.map(message => `${message.is_user ? 'Player' : message.name || 'Narrator'}: ${cleanMessageContent(message)}`).join('\n\n');
    const plan = { ...intent, scopeId, chatId, narrative, messageIds: selected.map(message => message.message_id),
        destination: { id: book.id, name: book.name, revision: Number(book.revision) },
        scopeRevision: Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0) };
    if (Buffer.byteLength(JSON.stringify(plan)) > 8 * 1024 * 1024) throw new MultihogStateError('Scene archive context is too large.', 'AGENT_PLAN_TOO_LARGE', 413);
    return plan;
}

export function parseArchivedScene(content) {
    const invalid = () => { throw new MultihogStateError('Scene Archiver returned an invalid bounded scene record.', 'SCENE_ARCHIVE_INVALID_OUTPUT', 502); };
    let scene;
    try { scene = JSON.parse(content); } catch { invalid(); }
    if (!scene || typeof scene !== 'object' || Array.isArray(scene)
        || Object.keys(scene).some(key => !['id', 'desc', 'content', 'keys'].includes(key))
        || Object.keys(scene).length !== 4 || !Array.isArray(scene.keys) || scene.keys.length < 1 || scene.keys.length > 6) invalid();
    for (const [key, max] of [['id', 160], ['desc', 512], ['content', 32_000]]) {
        if (typeof scene[key] !== 'string' || !scene[key].trim() || scene[key].length > max || /[\x00-\x1f]/.test(key === 'content' ? scene[key].replace(/[\n\r\t]/g, '') : scene[key])) invalid();
    }
    if (scene.keys.some(key => typeof key !== 'string' || !key.trim() || key.length > 160 || /[\x00-\x1f]/.test(key))
        || /\[\/?(?:CORE|MAP)\]/i.test(scene.content)) invalid();
    return { label: scene.id.trim(), description: scene.desc.trim(), content: scene.content.trim(), keys: [...new Set(scene.keys.map(key => key.trim()))] };
}

/** One acknowledged commit owns scene creation, activation, history, effects and projection state. */
export async function executeSceneArchive({ repository, lore, job, run, plan, provider, profile, secrets }) {
    const destination = plan.destination;
    const inspect = () => {
        if (destination.id !== null) {
            const book = repository.database.prepare(`SELECT b.name, b.revision,
                (SELECT count(*) FROM scope_books other WHERE other.lorebook_id = b.id) AS scope_count
                FROM lorebooks b JOIN scope_books s ON s.lorebook_id = b.id WHERE b.id = ? AND s.scope_id = ?`).get(destination.id, plan.scopeId);
            if (!book || book.name !== destination.name || Number(book.revision) !== destination.revision || Number(book.scope_count) !== 1) {
                throw new MultihogStateError('Scene archive destination changed after queueing.', 'SCENE_ARCHIVE_DESTINATION_CONFLICT', 409);
            }
        }
        const scope = lore.getScopeState(plan.scopeId);
        if (scope.revision !== plan.scopeRevision) throw new MultihogStateError('Scene archive scope changed after queueing.', 'LORE_SCOPE_CONFLICT', 409);
        return scope;
    };
    inspect();
    const response = await collectUtilityOutput(provider, { purpose: 'Scene Archiver', runId: run.id, profile, secrets, stream: true, tools: [],
        messages: [{ role: 'system', content: 'Summarize the committed recent narrative as one scene archive entry. Return ONLY a JSON object with id (short descriptive title), desc (short description), content (complete factual summary), keys (1–6 concise keywords). No explanation, fences, CORE or MAP blocks. Never invent events.' },
            { role: 'user', content: `## RECENT CHAT\n${plan.narrative}\n\n## USER HINT\n${plan.instruction || '(none)'}` }] });
    const scene = parseArchivedScene(response.content);
    const scope = inspect();
    return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, loreRepository: lore,
        componentChecks: [{ component: 'campaign-config', expectedRevision: run.promptSnapshot.components?.['campaign-config']?.revision || 0 }],
        loreWrite: { expectedScopeRevision: plan.scopeRevision, expectedBookRevisions: { [destination.name]: destination.revision },
            operations: [{ op: 'create', book: destination.name, category: 'EVENT', label: scene.label, keys: scene.keys, content: scene.content,
                bookMetadata: { extensions: { multihog: { sceneArchive: true } } }, extensions: { multihog: { sceneArchive: true } } }],
            scopeState: { ...scope.value, activeRouterKeys: [...new Set([...(scope.value.activeRouterKeys || []), '$created:0'])],
                campaignBooks: [...new Set([...(scope.value.campaignBooks || []), destination.name])],
                routerLog: [...(scope.value.routerLog || []), { time: Date.now(), record: ['$created:0'], reason: `Saved scene: ${scene.description}` }].slice(-100) } },
        output: { sceneArchived: true, description: scene.description, book: destination.name, messageIds: plan.messageIds } });
}
