import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { migrateLegacySettings } from '../src/app-state/migration.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { migrateUnifiedUserState } from '../src/user-state/migration.js';

function makeDirectories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-user-state-migration-'));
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

describe('resumable unified user-state migration', () => {
    let directories;

    beforeEach(() => {
        directories = makeDirectories();
    });

    afterEach(() => {
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test('imports split app documents after chat import and rekeys the campaign to its immutable chat ID', async () => {
        const chatName = 'Game Master - 2026-08-31@02h50m30s671ms';
        let unified = new AppStateRepository(directories.root);
        unified.close();
        let chats = new ChatStateRepository(directories, { importExisting: false });
        const created = chats.createChat({
            kind: 'character', ownerKey: 'Game Master', name: chatName,
            messages: [], mutationId: 'create-imported-chat',
        });
        chats.close();

        const splitPath = path.join(directories.root, 'app-state.sqlite3');
        let split = new AppStateRepository(directories.root, { databasePath: splitPath });
        split.commitDocument({ type: 'native-settings', key: 'current', value: { retained: 'native' },
            expectedRevision: 0, mutationId: 'split-native' });
        split.commitDocument({ type: 'multihog-global', key: 'current', value: { retained: 'global' },
            expectedRevision: 0, mutationId: 'split-global' });
        split.commitDocument({ type: 'multihog-campaign', key: chatName, value: { currentMemo: 'retained campaign' },
            expectedRevision: 0, mutationId: 'split-campaign' });
        split.setMetadata('migration-manifest', JSON.stringify({ version: 1, sourceFile: 'settings.json' }));
        split.close();

        const migration = await migrateUnifiedUserState(directories);

        unified = new AppStateRepository(directories.root);
        chats = new ChatStateRepository(directories, { importExisting: false });
        try {
            expect(unified.getDocument('native-settings', 'current').value).toEqual({ retained: 'native' });
            expect(unified.getDocument('multihog-global', 'current').value).toEqual({ retained: 'global' });
            expect(unified.getDocument('multihog-campaign', chatName)).toBeNull();
            expect(unified.getDocument('multihog-campaign', created.chatId).value.currentMemo).toBe('retained campaign');
            expect(chats.getChat(created.chatId).name).toBe(chatName);
            expect(unified.getMetadata('unified-app-imported')).not.toBeNull();
            expect(unified.getMetadata('unified-migration')).not.toBeNull();
            expect(unified.getMetadata('migration-manifest')).not.toBeNull();
            expect(fs.existsSync(path.join(migration.archiveRoot, 'user-state.before-resume.sqlite3'))).toBe(true);
            expect(fs.existsSync(path.join(migration.archiveRoot, 'app-state.sqlite3'))).toBe(true);
        } finally {
            chats.close();
            unified.close();
        }
    });

    test('creates explicit empty documents only for a verified blank unified database', () => {
        const repository = new AppStateRepository(directories.root);
        try {
            repository.setMetadata('unified-migration', JSON.stringify({ completedAt: Date.now() }));
            const manifest = migrateLegacySettings(repository, directories.root);
            expect(manifest.initializedBlank).toBe(true);
            expect(repository.getDocument('native-settings', 'current').value).toEqual({});
            expect(repository.getDocument('multihog-global', 'current').value).toEqual({});
        } finally {
            repository.close();
        }
    });
});
