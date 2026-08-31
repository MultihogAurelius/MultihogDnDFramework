import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatLoadTokenError, ChatRevisionConflictError } from '../src/chat-state/errors.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';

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
    let repository;

    beforeEach(() => {
        directories = makeDirectories();
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds, importExisting: false });
        repository = new ChatStateRepository(directories, { importExisting: false });
    });

    afterEach(() => {
        repository?.close();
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

    test('persists interrupted streaming drafts without changing chat revision', () => {
        const created = create();
        const started = repository.startStream({
            chatId: created.chatId, expectedRevision: 1, loadToken: created.loadToken,
            mutationId: 'stream-start', payload: { name: 'Sera', mes: '' },
        });
        repository.checkpointStream({
            draftId: started.draftId, expectedDraftRevision: 1,
            mutationId: 'stream-progress', payload: { name: 'Sera', mes: 'partial reply' },
        });
        const loaded = repository.getChat(created.chatId);
        expect(loaded.revision).toBe(1);
        expect(loaded.drafts[0]).toMatchObject({ revision: 2, payload: { mes: 'partial reply' } });
        const finished = repository.finishStream({
            draftId: started.draftId, expectedDraftRevision: 2, mutationId: 'stream-finish',
        });
        expect(finished.revision).toBe(2);
        expect(repository.getChat(created.chatId).messages.at(-1).mes).toBe('partial reply');
    });
});
