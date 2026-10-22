import { changeLoreHistory } from './lore-history-intent.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';

describe('committed first-party lifecycle events', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let created;

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-lifecycle-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        app = new AppStateRepository(root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        multihog = new MultihogRepository(root);
        created = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Story', messages: [],
            mutationId: 'create-story' });
    });

    afterEach(() => {
        multihog?.close();
        lore?.close();
        chats?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test('chat and scoped lore events carry immutable IDs, revisions, and mutation IDs once', () => {
        const saved = chats.commitChat({
            chatId: created.chatId, expectedRevision: created.revision, loadToken: created.loadToken,
            mutationId: 'append-line',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'At the ford.' } }],
        });
        const messageId = chats.getChat(created.chatId).messages[0].message_id;
        const chatEvents = multihog.listEvents({ chatId: created.chatId })
            .filter(event => event.type === 'chat:committed');
        expect(chatEvents.map(event => [event.mutationId, event.chatRevision]))
            .toEqual([['create-story', 1], ['append-line', saved.revision]]);
        expect(chatEvents.at(-1)).toMatchObject({
            chatId: created.chatId, messageId, mutationId: 'append-line',
            payload: { action: 'chat.commit', operationTypes: ['message.append'], affectedMessageIds: [messageId] },
        });
        expect(JSON.stringify(chatEvents)).not.toContain('At the ford.');
        chats.commitChat({
            chatId: created.chatId, expectedRevision: created.revision, loadToken: created.loadToken,
            mutationId: 'append-line',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'At the ford.' } }],
        });
        expect(multihog.listEvents({ chatId: created.chatId }).filter(event => event.type === 'chat:committed'))
            .toHaveLength(2);

        lore.replaceBook('NPCs', { entries: {} }, { scopeId: created.chatId });
        expect(multihog.listEvents().some(event => event.type === 'lore:changed'
            && event.payload.action === 'book.replace'
            && event.payload.affectedBookIds.length === 1)).toBe(true);
        const committed = lore.commitEntries({
            scopeId: created.chatId, chatId: created.chatId, mutationId: 'create-sera',
            expectedScopeRevision: lore.getScopeState(created.chatId).revision,
            operations: [{ op: 'create', book: 'NPCs', category: 'NPC', label: 'Sera', keys: ['Sera'], content: 'A guide.' }],
        });
        const loreEvent = multihog.listEvents({ chatId: created.chatId })
            .find(event => event.mutationId === 'create-sera');
        expect(loreEvent).toMatchObject({
            type: 'lore:changed', chatId: created.chatId, chatRevision: saved.revision,
            payload: { action: 'entries.commit', scopeId: created.chatId,
                affectedIds: [committed.created[0].id] },
        });
        expect(multihog.listEvents({ chatId: created.chatId }).filter(event => event.mutationId === 'create-sera'))
            .toHaveLength(1);
        const scope = lore.getScopeState(created.chatId);
        lore.saveScopeState({ scopeId: created.chatId, chatId: created.chatId,
            mutationId: 'activate-sera', expectedRevision: scope.revision,
            state: { ...scope.value, activeRouterKeys: [committed.created[0].id] } });
        expect(multihog.listEvents({ chatId: created.chatId }).find(event => event.mutationId === 'activate-sera'))
            .toMatchObject({ type: 'lore:changed', payload: { action: 'scope.save', scopeId: created.chatId } });
    });

    test('an aborted chat or lore transaction publishes no event', () => {
        const before = multihog.listEvents({ chatId: created.chatId }).length;
        chats.testHooks.beforeCommit = () => { throw new Error('chat fault'); };
        expect(() => chats.commitChat({
            chatId: created.chatId, expectedRevision: created.revision, loadToken: created.loadToken,
            mutationId: 'chat-fault', operations: [{ type: 'message.append', payload: { mes: 'Lost.' } }],
        })).toThrow('chat fault');
        delete chats.testHooks.beforeCommit;
        expect(multihog.listEvents({ chatId: created.chatId })).toHaveLength(before);
        expect(chats.getChat(created.chatId).messages).toEqual([]);

        lore.testHooks.beforeDatabaseCommit = () => { throw new Error('lore fault'); };
        expect(() => lore.commitEntries({
            scopeId: created.chatId, chatId: created.chatId, mutationId: 'lore-fault',
            expectedScopeRevision: lore.getScopeState(created.chatId).revision,
            operations: [{ op: 'create', book: 'NPCs', category: 'NPC', label: 'Mira', content: 'Lost.' }],
        })).toThrow('lore fault');
        delete lore.testHooks.beforeDatabaseCommit;
        expect(multihog.listEvents({ chatId: created.chatId })).toHaveLength(before);
        expect(lore.catalog({ scopeId: created.chatId })).toEqual([]);
    });

    test('book replacement, attachment and deletion notify real scopes and preserve removed IDs', () => {
        const other = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Other', messages: [], mutationId: 'other' });
        const first = lore.replaceBook('Unrelated mutable title', { entries: {
            0: { comment: 'Sera', content: 'Secret body', key: ['Sera'] },
        } }, { scopeId: created.chatId });
        const publicId = lore.catalog({ scopeId: created.chatId })[0].id;
        lore.attachBookToScope(other.chatId, first.name);
        const count = multihog.listEvents().length;
        lore.attachBookToScope(other.chatId, first.name);
        expect(multihog.listEvents()).toHaveLength(count);
        expect(multihog.listEvents({ chatId: other.chatId }).at(-1)).toMatchObject({
            type: 'lore:changed', payload: { action: 'scope.attach', affectedBookIds: [first.bookId] },
        });
        lore.replaceBook(first.name, { entries: {} }, { expectedRevision: first.revision });
        for (const chatId of [created.chatId, other.chatId]) {
            expect(multihog.listEvents({ chatId }).at(-1)).toMatchObject({
                type: 'lore:changed', payload: { action: 'book.replace', scopeId: chatId,
                    affectedIds: [publicId], books: [{ bookId: first.bookId, revision: 2, deleted: false }] },
            });
        }
        lore.deleteBook(first.name);
        for (const chatId of [created.chatId, other.chatId]) {
            expect(multihog.listEvents({ chatId }).at(-1)).toMatchObject({
                type: 'lore:changed', payload: { action: 'book.delete', scopeId: chatId,
                    books: [{ bookId: first.bookId, revision: null, deleted: true }] },
            });
        }
        expect(JSON.stringify(multihog.listEvents())).not.toContain('Secret body');
    });

    test('bootstrap establishes a cursor and feed distinguishes pages, retention gaps and restored heads', () => {
        const cursor = multihog.bootstrap(created.chatId).eventCursor;
        expect(multihog.eventFeed({ after: cursor })).toMatchObject({ events: [], cursor, resetRequired: false, hasMore: false });
        for (let index = 0; index < 3; index++) {
            multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
                expectedRevision: index, mutationId: `config-${index}`,
                operations: [{ type: 'set', path: 'enabled', value: Boolean(index % 2) }] });
        }
        const first = multihog.eventFeed({ after: cursor, limit: 2 });
        expect(first).toMatchObject({ resetRequired: false, hasMore: true });
        expect(first.events).toHaveLength(2);
        const second = multihog.eventFeed({ after: first.cursor });
        expect(second.events).toHaveLength(1);
        expect(second.hasMore).toBe(false);
        expect(multihog.eventFeed({ after: second.head + 1 }).resetRequired).toBe(true);
        multihog.database.prepare('DELETE FROM multihog_lifecycle_events WHERE sequence <= ?').run(first.cursor);
        expect(multihog.eventFeed({ after: cursor })).toMatchObject({ events: [], resetRequired: true });
        expect(() => multihog.eventFeed({ after: -1 })).toThrow('cursor');
        expect(() => multihog.eventFeed({ after: 1.5 })).toThrow('cursor');
    });

    test('abort and lore undo carry the committed chat identity, not the visible chat', () => {
        const queued = chats.queueGeneration({ chatId: created.chatId, expectedRevision: created.revision,
            loadToken: created.loadToken, mutationId: 'queue-abort', userMessage: { is_user: true, mes: 'Go.' } });
        multihog.abortGeneration(queued.runId);
        expect(multihog.listEvents({ chatId: created.chatId }).at(-1)).toMatchObject({
            type: 'generation:failed', chatId: created.chatId, generationId: queued.runId,
            chatRevision: chats.getChat(created.chatId).revision, payload: { status: 'aborted' },
        });
        const pass = lore.commitEntries({ scopeId: created.chatId, chatId: created.chatId, mutationId: 'undo-pass',
            expectedScopeRevision: 0, operations: [{ op: 'create', book: 'Events', category: 'EVENT', label: 'Arrival', content: 'Arrived.' }] });
        changeLoreHistory(lore, 'undo', created.chatId);
        expect(multihog.listEvents({ chatId: created.chatId }).at(-1)).toMatchObject({
            type: 'lore:changed', payload: { action: 'history.undo', affectedIds: [pass.created[0].id] },
        });
        changeLoreHistory(lore, 'redo', created.chatId);
        expect(multihog.listEvents({ chatId: created.chatId }).at(-1)).toMatchObject({
            type: 'lore:changed', payload: { action: 'history.redo', affectedIds: [pass.created[0].id] },
        });
    });

    test('the lifecycle feed remains bounded after repeated chat mutations', () => {
        const insert = chats.database.prepare(`INSERT INTO multihog_lifecycle_events(
            event_type, mutation_id, committed_at) VALUES ('test:older', ?, 1)`);
        for (let index = 0; index < 2_005; index++) insert.run(`older:${index}`);
        chats.commitChat({
            chatId: created.chatId, expectedRevision: created.revision, loadToken: created.loadToken,
            mutationId: 'bounded-append',
            operations: [{ type: 'message.append', payload: { mes: 'New.' } }],
        });
        expect(Number(chats.database.prepare('SELECT count(*) AS count FROM multihog_lifecycle_events').get().count))
            .toBe(2_000);
        expect(multihog.listEvents({ chatId: created.chatId }).at(-1).mutationId).toBe('bounded-append');
    });
});
