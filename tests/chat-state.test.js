import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AppStateRepository } from '../src/app-state/repository.js';
import { createDatabaseBackup, maintainRecoveryBases, maintainScheduledBackups } from '../src/app-state/backup.js';
import { ChatLoadTokenError, ChatRevisionConflictError } from '../src/chat-state/errors.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

function makeDirectories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-chat-state-'));
    const directories = {
        root,
        chats: path.join(root, 'chats'),
        groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'),
        worlds: path.join(root, 'worlds'),
    };
    for (const directory of Object.values(directories).slice(1)) fs.mkdirSync(directory, { recursive: true });
    return directories;
}

describe('SQLite chat authority', () => {
    let directories;
    let app;
    let lore;
    let multihog;
    let repository;

    beforeEach(() => {
        directories = makeDirectories();
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds, importExisting: false });
        repository = new ChatStateRepository(directories, { importExisting: false });
        multihog = new MultihogRepository(directories.root);
    });

    afterEach(() => {
        repository?.close();
        multihog?.close();
        lore?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function create(name = 'Campaign One') {
        return repository.createChat({
            kind: 'character', ownerKey: 'sera', name, metadata: { custom: true },
            messages: [{ name: 'Sera', mes: 'First message', extra: { extensionField: 7 } }],
            mutationId: `create-${name}`,
        });
    }

    test('metadata leaf patches preserve messages and unrelated fields, with idempotent acknowledgement', () => {
        const created = create(), before = repository.getChat(created.chatId);
        const request = { chatId: created.chatId, expectedRevision: 1, loadToken: created.loadToken, mutationId: 'persona-lock',
            operations: [{ type: 'metadata.patch', patch: { persona: 'avatar.png' } }] };
        const result = repository.commitChat(request);
        expect(repository.getChat(created.chatId)).toMatchObject({ metadata: { custom: true, persona: 'avatar.png' }, messages: before.messages });
        expect(repository.commitChat(request)).toMatchObject({ chatId: created.chatId, revision: result.revision });
        expect(repository.getChat(created.chatId).revision).toBe(2);
    });

    test('native metadata saves preserve the selected scenario and the empty transcript', () => {
        const created = repository.createChat({ kind: 'character', ownerKey: 'sera', name: 'Awaiting opening', mutationId: 'create-empty' });
        const scenario = { title: 'Last Train', openingScene: 'The last train arrives.', context: 'The conductor has a secret.' };
        const patched = repository.commitChat({ ...created, expectedRevision: created.revision, mutationId: 'select-scenario',
            operations: [{ type: 'metadata.patch', patch: { multihogScenario: scenario } }] });
        const saved = repository.commitChat({ ...patched, expectedRevision: patched.revision, mutationId: 'native-settings-save',
            operations: [{ type: 'metadata.replace', metadata: { custom: true } }] });
        expect(repository.getChat(created.chatId)).toMatchObject({ messages: [], metadata: { multihogScenario: scenario, custom: true } });
        repository.commitChat({ ...saved, expectedRevision: saved.revision, mutationId: 'native-snapshot-save',
            operations: [{ type: 'snapshot.replace', messages: [], metadata: { custom: false } }] });
        expect(repository.getChat(created.chatId)).toMatchObject({ messages: [], metadata: { multihogScenario: scenario, custom: false } });
    });

    test('invalid metadata patches roll back otherwise valid operations and preserve the loaded revision', () => {
        const created = create(), before = repository.getChat(created.chatId);
        for (const patch of [[], 'invalid', null, { storage: {} }, JSON.parse('{"__proto__":{}}')]) {
            expect(() => repository.commitChat({ chatId: created.chatId, expectedRevision: 1, loadToken: created.loadToken,
                mutationId: `invalid-${JSON.stringify(patch)}`, operations: [{ type: 'metadata.patch', patch: { persona: 'avatar.png' } }, { type: 'metadata.patch', patch }] }))
                .toThrow(expect.objectContaining({ code: 'INVALID_METADATA' }));
            expect(repository.getChat(created.chatId)).toEqual(before);
        }
    });

    test('keeps immutable IDs across rename and preserves arbitrary message fields', () => {
        const created = create();
        const before = repository.getChat(created.chatId);
        const messageId = before.messages[0].message_id;
        const renamed = repository.renameChat({
            chatId: created.chatId, name: 'Renamed Campaign', expectedRevision: 1,
            loadToken: created.loadToken, mutationId: 'rename',
        });
        expect(renamed.chatId).toBe(created.chatId);
        expect(repository.getChat(created.chatId)).toMatchObject({
            chatId: created.chatId,
            name: 'Renamed Campaign',
            messages: [{ message_id: messageId, extra: { extensionField: 7 } }],
        });
    });

    test('requires a successful exact-revision load and rejects stale writers', () => {
        const created = create();
        expect(() => repository.commitChat({
            chatId: created.chatId, expectedRevision: 1, mutationId: 'missing-token',
            operations: [{ type: 'message.append', payload: { mes: 'unsafe' } }],
        })).toThrow(ChatLoadTokenError);

        const first = repository.commitChat({
            chatId: created.chatId, expectedRevision: 1, loadToken: created.loadToken, mutationId: 'winner',
            operations: [{ type: 'message.append', payload: { name: 'User', mes: 'safe' } }],
        });
        expect(first.revision).toBe(2);
        expect(() => repository.commitChat({
            chatId: created.chatId, expectedRevision: 1, loadToken: created.loadToken, mutationId: 'stale',
            operations: [{ type: 'message.append', payload: { mes: 'overwrite' } }],
        })).toThrow(ChatRevisionConflictError);
        expect(repository.getChat(created.chatId).messages.map(message => message.mes))
            .toEqual(['First message', 'safe']);
    });

    test('rejects an accidental empty snapshot without explicit clear', () => {
        const created = create();
        expect(() => repository.commitChat({
            chatId: created.chatId, expectedRevision: 1, loadToken: created.loadToken,
            mutationId: 'empty', operations: [{ type: 'snapshot.replace', messages: [] }],
        })).toThrow('empty snapshot');
        expect(repository.getChat(created.chatId).messages).toHaveLength(1);
    });

    test('saves metadata and an empty snapshot on an already-empty chat without authorizing deletion', () => {
        const created = repository.createChat({ kind: 'character', ownerKey: 'sera', name: 'Empty',
            messages: [], metadata: { old: true }, mutationId: 'empty-create' });
        const saved = repository.commitChat({ chatId: created.chatId, expectedRevision: created.revision,
            loadToken: created.loadToken, mutationId: 'empty-metadata',
            operations: [{ type: 'metadata.replace', metadata: { persona: 'Cormac.png', custom: { x: 1 } } }] });
        expect(repository.getChat(created.chatId)).toMatchObject({ messages: [],
            metadata: { persona: 'Cormac.png', custom: { x: 1 } } });
        expect(repository.getChat(created.chatId).metadata.old).toBeUndefined();
        repository.commitChat({ chatId: created.chatId, expectedRevision: saved.revision,
            loadToken: saved.loadToken, mutationId: 'empty-noop',
            operations: [{ type: 'snapshot.replace', messages: [], metadata: { persona: 'Cormac.png' } }] });
        expect(repository.getChat(created.chatId).messages).toEqual([]);
    });

    test('metadata replacement never touches messages and stale metadata writes fail closed', () => {
        const created = create();
        const messages = repository.getChat(created.chatId).messages;
        const request = { chatId: created.chatId, expectedRevision: created.revision, loadToken: created.loadToken,
            mutationId: 'metadata-only', operations: [{ type: 'metadata.replace', metadata: { persona: 'Cormac.png' } }] };
        repository.commitChat(request);
        expect(repository.getChat(created.chatId).messages).toEqual(messages);
        expect(() => repository.commitChat({ ...request, mutationId: 'stale-metadata' })).toThrow(ChatRevisionConflictError);
        expect(repository.getChat(created.chatId).messages).toEqual(messages);
    });

    test('inserts a new snapshot message before a retained message without an ordinal collision', () => {
        const created = create();
        const retained = repository.getChat(created.chatId).messages[0];
        const insertedId = crypto.randomUUID();
        const committed = repository.commitChat({
            chatId: created.chatId,
            expectedRevision: 1,
            loadToken: created.loadToken,
            mutationId: 'snapshot-insert-before-retained',
            operations: [{
                type: 'snapshot.replace',
                messages: [
                    { message_id: insertedId, name: 'User', mes: 'Inserted first' },
                    retained,
                ],
            }],
        });

        expect(committed.revision).toBe(2);
        expect(repository.getChat(created.chatId).messages.map(message => [message.message_id, message.mes]))
            .toEqual([
                [insertedId, 'Inserted first'],
                [retained.message_id, 'First message'],
            ]);
    });

    test('rejects a snapshot that could erase an unresolved generation', () => {
        const created = create();
        const retained = repository.getChat(created.chatId).messages;
        const queued = repository.queueGeneration({
            chatId: created.chatId,
            expectedRevision: created.revision,
            loadToken: created.loadToken,
            mutationId: 'queue-then-omit',
            userMessage: { name: 'Sera', is_user: true, mes: 'Look around.' },
        });
        expect(repository.getChat(created.chatId).messages).toHaveLength(2);

        expect(() => repository.commitChat({
            chatId: created.chatId,
            expectedRevision: queued.revision,
            loadToken: queued.loadToken,
            mutationId: 'save-without-turn',
            operations: [{ type: 'snapshot.replace', messages: retained }],
        })).toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
        expect(repository.getChat(created.chatId).messages).toHaveLength(2);
        expect(multihog.getGenerationRun(queued.runId)).toMatchObject({
            chatId: created.chatId,
            userMessageId: queued.userMessageId,
        });
        expect(multihog.getGenerationRun(queued.runId).draftId).toBeTruthy();
        expect(repository.getChat(created.chatId).drafts).toHaveLength(1);
    });

    test('rejects all legacy snapshot saves while the Narrator draft is in flight', () => {
        const created = create();
        const queued = repository.queueGeneration({
            chatId: created.chatId,
            expectedRevision: created.revision,
            loadToken: created.loadToken,
            mutationId: 'queue-placeholder',
            userMessage: { name: 'Sera', is_user: true, mes: 'Keep walking.' },
        });
        const before = repository.getChat(created.chatId);
        const placeholder = {
            message_id: queued.assistantMessageId,
            name: 'Narrator',
            is_user: false,
            mes: '',
            extra: { streaming: true },
        };
        expect(() => repository.commitChat({
            chatId: created.chatId,
            expectedRevision: queued.revision,
            loadToken: queued.loadToken,
            mutationId: 'save-placeholder',
            operations: [{ type: 'snapshot.replace', messages: [...before.messages, placeholder] }],
        })).toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
        expect(repository.getChat(created.chatId).messages.map(message => message.message_id))
            .toEqual(before.messages.map(message => message.message_id));
        expect(multihog.getGenerationRun(queued.runId).draftId).toBe(queued.draftId);
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.draftId).toBe(queued.draftId);
        expect(run.status).toBe('queued');
        expect(repository.getChat(created.chatId).drafts[0].draftId).toBe(queued.draftId);
    });

    test('recreates a missing Narrator draft on retry after the stream row is deleted', () => {
        const created = create();
        const queued = repository.queueGeneration({
            chatId: created.chatId,
            expectedRevision: created.revision,
            loadToken: created.loadToken,
            mutationId: 'queue-lost-draft',
            userMessage: { name: 'Sera', is_user: true, mes: 'Retry the ford.' },
        });
        repository.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(queued.draftId);
        expect(multihog.getGenerationRun(queued.runId).draftId).toBeNull();
        const job = multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'narrator');
        repository.database.prepare(`UPDATE multihog_generation_jobs SET status = 'failed', attempt_count = 4,
            error_json = '{"code":"DRAFT_NOT_FOUND"}' WHERE id = ?`).run(job.id);
        repository.database.prepare(`UPDATE multihog_generation_runs SET status = 'barrier_failed' WHERE id = ?`)
            .run(queued.runId);
        const retried = multihog.retryGeneration(queued.runId);
        expect(retried.run.draftId).toBeTruthy();
        expect(retried.run.status).toBe('queued');
        expect(repository.getChat(created.chatId).drafts[0].draftId).toBe(retried.run.draftId);
    });

    test('soft deletes, removes its projection, and restores complete content', () => {
        const created = create();
        const projection = path.join(directories.chats, 'sera', `${created.chatId}.jsonl`);
        expect(fs.existsSync(projection)).toBe(true);
        const deleted = repository.deleteChat({
            chatId: created.chatId, expectedRevision: 1, loadToken: created.loadToken, mutationId: 'delete',
        });
        expect(deleted.deleted).toBe(true);
        expect(fs.existsSync(projection)).toBe(false);
        const restored = repository.restoreChat({ chatId: created.chatId, expectedRevision: 2, mutationId: 'restore' });
        expect(restored.restored).toBe(true);
        expect(repository.getChat(created.chatId).messages[0].mes).toBe('First message');
        expect(fs.existsSync(projection)).toBe(true);
    });

    test('maintains and repairs full-text search', () => {
        const created = create();
        expect(repository.search('First', { chatId: created.chatId })[0].messageId).toBeTruthy();
        repository.database.exec("INSERT INTO chat_message_fts(chat_message_fts) VALUES ('delete-all')");
        repository.rebuildSearchIndex();
        expect(repository.search('First', { chatId: created.chatId })).toHaveLength(1);
    });

    test('keeps client-assigned create identity and accepts issued load tokens across restart', () => {
        const requestedId = crypto.randomUUID();
        const request = {
            chatId: requestedId, kind: 'character', ownerKey: 'sera', name: 'Retry-safe',
            messages: [{ mes: 'only once' }], mutationId: 'retry-safe-create',
        };
        const first = repository.createChat(request);
        expect(repository.createChat(request)).toMatchObject({ chatId: requestedId, revision: 1 });
        repository.close();
        repository = new ChatStateRepository(directories, { importExisting: false });
        const loaded = repository.getChat(requestedId);
        expect(loaded.messages).toHaveLength(1);
        expect(repository.commitChat({ chatId: requestedId, expectedRevision: 1, loadToken: first.loadToken,
            mutationId: 'after-restart', operations: [{ type: 'message.append', payload: { mes: 'still valid' } }] }))
            .toMatchObject({ chatId: requestedId, revision: 2 });
    });

    test('branches chat, campaign, and lore scope atomically onto new immutable IDs', () => {
        const source = create('Branch source');
        const sourceScope = 'source-scope';
        const book = lore.replaceBook('Source_NPCs', { entries: { 0: {
            uid: 0, key: ['Sera'], keysecondary: ['Captain'], comment: 'Sera', content: 'A captain.',
            extensions: { rpgCategory: 'NPC' },
        } } }, { scopeId: sourceScope });
        const sourceEntry = Object.values(book.data.entries)[0].extensions.multihogStableId;
        lore.saveScopeState({ scopeId: sourceScope, mutationId: 'scope-source', expectedRevision: 0,
            state: { activeRouterKeys: [sourceEntry], campaignBooks: ['Source_NPCs'] } });
        multihog.commitComponent({ scope: 'campaign', scopeId: source.chatId, component: 'campaign-config',
            expectedRevision: 0, mutationId: 'campaign-source',
            operations: [{ type: 'set', path: 'lorebookScopeId', value: sourceScope }] });
        multihog.commitComponent({ scope: 'campaign', scopeId: source.chatId, component: 'tracker',
            expectedRevision: 0, mutationId: 'tracker-source',
            operations: [{ type: 'set', path: 'npcRelationshipValues', value: { [sourceEntry]: { friendship: 3 } } }] });

        const targetId = crypto.randomUUID();
        const result = repository.branchChat({ sourceChatId: source.chatId, targetChatId: targetId,
            throughMessageId: repository.getChat(source.chatId).messages[0].message_id, name: 'Branch target',
            mutationId: 'atomic-branch', expectedRevision: 1, loadToken: source.loadToken });
        const targetCampaign = multihog.bootstrap(targetId).campaign;
        const targetScope = lore.getScopeState(targetId).value;

        expect(result).toMatchObject({ chatId: targetId, parentChatId: source.chatId, lorebookScopeId: targetId });
        expect(targetCampaign['campaign-config'].value.lorebookScopeId).toBe(targetId);
        const targetEntry = result.entryIdMap[sourceEntry];
        expect(targetEntry).toMatch(/^NPC:/);
        expect(targetEntry).not.toBe(sourceEntry);
        expect(targetScope.activeRouterKeys[0]).toBe(targetEntry);
        expect(targetCampaign.tracker.value.npcRelationshipValues).toHaveProperty(targetEntry);
        expect(lore.catalog({ scopeId: targetId })).toHaveLength(1);
        expect(lore.getScopeState(sourceScope).value.activeRouterKeys).toEqual([sourceEntry]);
    });

    test('restores acknowledged app and lore changes from verified base plus redo', async () => {
        await maintainRecoveryBases(repository);
        app.commitDocument({ type: 'multihog-global', key: 'current', value: { custom: 'kept' },
            expectedRevision: 0, mutationId: 'recover-global' });
        lore.replaceBook('Recovery', { entries: { 0: {
            uid: 0, key: ['Needle'], comment: 'Needle', content: 'Recovered lore',
        } } });
        lore.replaceBook('Recovery', { entries: { 0: {
            uid: 0, key: ['Needle'], comment: 'Needle', content: 'Recovered updated lore',
        } } });
        const loreEventSequences = multihog.listEvents().filter(event => event.type === 'lore:changed')
            .map(event => event.sequence);
        expect(loreEventSequences).toHaveLength(2);
        repository.close(); repository = null;
        multihog.close(); multihog = null;
        lore.close(); lore = null;
        app.close(); app = null;
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'deliberately corrupt');

        recoverUserStateDatabase(directories);
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds, importExisting: false });
        repository = new ChatStateRepository(directories, { importExisting: false });
        multihog = new MultihogRepository(directories.root);
        expect(app.getDocument('multihog-global', 'current').value.custom).toBe('kept');
        expect(lore.getBook('Recovery').entries['0'].content).toBe('Recovered updated lore');
        expect(multihog.listEvents().filter(event => event.type === 'lore:changed')
            .map(event => event.sequence)).toEqual(loreEventSequences);
    });

    test('never credits an old backup with the live database newer commit sequence', async () => {
        const first = await createDatabaseBackup(repository, 'daily');
        create('After backup');
        const coveragePath = path.join(directories.root, 'backups', 'user-state', `${first.name}.coverage.json`);
        fs.rmSync(coveragePath);
        const repaired = await createDatabaseBackup(repository, 'daily');
        expect(repaired.createdAt).toBe(first.createdAt);
        expect(repaired.coverage.sequence).toBe(0);
    });

    test('scheduled maintenance rolls daily and weekly backups over without reopening the repository', async () => {
        const directory = path.join(directories.root, 'backups', 'user-state');
        const firstDay = await maintainScheduledBackups(repository, '', new Date('2026-11-01T23:59:00Z'));
        expect(firstDay).toBe('2026-11-01');
        create('Between scheduled backups');
        expect(await maintainScheduledBackups(repository, firstDay, new Date('2026-11-01T23:59:59Z'))).toBe(firstDay);
        const nextDay = await maintainScheduledBackups(repository, firstDay, new Date('2026-11-02T00:09:00Z'));
        expect(nextDay).toBe('2026-11-02');
        const names = fs.readdirSync(directory);
        expect(names.filter(name => /^user-state-weekly-.*\.sqlite3$/.test(name))).toHaveLength(2);
        const coverage = date => JSON.parse(fs.readFileSync(path.join(directory, `user-state-daily-${date}.sqlite3.coverage.json`), 'utf8'));
        expect(coverage(firstDay).sequence).toBe(0);
        expect(coverage(nextDay).sequence).toBeGreaterThan(0);
    });
});
