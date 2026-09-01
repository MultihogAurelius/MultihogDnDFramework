import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { initializeUserStateDatabase } from '../src/user-state/initialization.js';

function makeDirectories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-user-state-initialization-'));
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

describe('clean first-party user-state initialization', () => {
    let directories;

    beforeEach(() => {
        directories = makeDirectories();
    });

    afterEach(() => {
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test('creates one empty authority without reading split databases or JSONL files', () => {
        const splitPath = path.join(directories.root, 'app-state.sqlite3');
        const split = new AppStateRepository(directories.root, { databasePath: splitPath });
        split.commitDocument({ type: 'native-settings', key: 'current', value: { mustNotImport: true },
            expectedRevision: 0, mutationId: 'split-native' });
        split.close();
        const ownerDirectory = path.join(directories.chats, 'Game Master');
        fs.mkdirSync(ownerDirectory, { recursive: true });
        fs.writeFileSync(path.join(ownerDirectory, 'Legacy Chat.jsonl'),
            `${JSON.stringify({ chat_metadata: {} })}\n${JSON.stringify({ is_user: true, mes: 'must not import' })}\n`);

        const result = initializeUserStateDatabase(directories);
        const unified = new AppStateRepository(directories.root);
        const chats = new ChatStateRepository(directories, { reconcileProjections: false });
        try {
            expect(result.created).toBe(true);
            expect(unified.getDocument('native-settings', 'current')).toBeNull();
            expect(chats.listChats()).toEqual([]);
            expect(fs.existsSync(path.join(ownerDirectory, 'Legacy Chat.jsonl'))).toBe(true);
        } finally {
            chats.close();
            unified.close();
        }
    });

    test('verifies and retains an existing unified database', () => {
        initializeUserStateDatabase(directories);
        const unified = new AppStateRepository(directories.root);
        unified.commitDocument({ type: 'native-settings', key: 'current', value: { retained: true },
            expectedRevision: 0, mutationId: 'unified-native' });
        unified.close();

        const result = initializeUserStateDatabase(directories);
        const reopened = new AppStateRepository(directories.root);
        try {
            expect(result.created).toBe(false);
            expect(reopened.getDocument('native-settings', 'current').value).toEqual({ retained: true });
        } finally {
            reopened.close();
        }
    });
});
