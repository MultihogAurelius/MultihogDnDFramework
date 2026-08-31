import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import {
    buildResetPlan,
    executeReset,
    main,
    scrubMultihogGlobal,
    scrubNativeSettings,
} from '../scripts/reset-user-content.js';

function makeFixture() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-reset-'));
    const dataRoot = path.join(tempRoot, 'data');
    const userRoot = path.join(dataRoot, 'default-user');
    fs.mkdirSync(path.join(userRoot, 'characters'), { recursive: true });
    fs.mkdirSync(path.join(userRoot, 'worlds'), { recursive: true });
    fs.mkdirSync(path.join(userRoot, 'extensions'), { recursive: true });
    fs.mkdirSync(path.join(userRoot, 'user', 'files'), { recursive: true });
    fs.writeFileSync(path.join(userRoot, 'characters', 'npc.png'), 'content');
    fs.writeFileSync(path.join(userRoot, 'worlds', 'Campaign.json'), '{"entries":{}}');
    fs.writeFileSync(path.join(userRoot, 'user', 'files', 'attachment.txt'), 'content');
    fs.writeFileSync(path.join(userRoot, 'content.log'), 'seeded');
    fs.writeFileSync(path.join(userRoot, 'secrets.json'), '{"key":"secret"}');

    const database = new DatabaseSync(path.join(userRoot, 'app-state.sqlite3'));
    database.exec(`
        CREATE TABLE documents (
            document_type TEXT NOT NULL, document_key TEXT NOT NULL, revision INTEGER NOT NULL,
            payload TEXT NOT NULL, checksum TEXT NOT NULL, mutation_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
            PRIMARY KEY(document_type, document_key)
        );
        CREATE TABLE checkpoints (id INTEGER PRIMARY KEY, document_type TEXT, document_key TEXT);
        CREATE TABLE write_receipts (
            document_type TEXT, document_key TEXT, mutation_id TEXT, request_checksum TEXT,
            expected_revision INTEGER, result_revision INTEGER, result_checksum TEXT, committed_at INTEGER
        );
    `);
    const insert = database.prepare(`INSERT INTO documents(document_type, document_key, revision, payload,
        checksum, mutation_id, updated_at) VALUES (?, ?, 1, ?, 'old', 'old', 1)`);
    insert.run('native-settings', 'current', JSON.stringify({
        active_character: 'npc.png', user_avatar: 'persona.png', tags: [{ id: 1 }], tag_map: { npc: [1] },
        extension_settings: { rpg_tracker: { chatStates: { x: {} } }, attachments: [{ url: 'x' }], keep: true },
        power_user: { persona_descriptions: { 'persona.png': { description: 'x' } }, keep: true },
        world_info_settings: { world_info: { globalSelect: ['Campaign'] }, world_info_depth: 3 },
    }));
    insert.run('multihog-global', 'current', JSON.stringify({
        routerHistory: [{ bookSnapshots: { Campaign: {} } }], npcLibrary: [{ name: 'A' }],
        characterCreatorDraft: { name: 'A' }, routerSystemPromptTemplate: 'keep',
    }));
    insert.run('multihog-campaign', 'chat-1', JSON.stringify({ currentMemo: 'delete me' }));
    database.prepare('INSERT INTO checkpoints VALUES (1, ?, ?)').run('multihog-campaign', 'chat-1');
    database.prepare('INSERT INTO write_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('multihog-campaign', 'chat-1', 'm', 'request', 0, 1, 'result', 1);
    database.close();
    return { tempRoot, dataRoot, userRoot };
}

describe('one-time user content reset', () => {
    it('scrubs content references without removing unrelated configuration', () => {
        const native = scrubNativeSettings({
            active_character: 'a', tags: [1], tag_map: { a: [1] },
            extension_settings: { rpg_tracker: { history: [1] }, lorebook_agent: { chatStates: { old: {} } }, keep: 7 },
            power_user: { persona_descriptions: { a: {} }, keep: 9 },
            world_info_settings: { world_info: { globalSelect: ['a'] }, world_info_depth: 4 },
        });
        expect(native.active_character).toBe('');
        expect(native.extension_settings.rpg_tracker).toBeUndefined();
        expect(native.extension_settings.lorebook_agent).toBeUndefined();
        expect(native.extension_settings.keep).toBe(7);
        expect(native.power_user.keep).toBe(9);
        expect(native.world_info_settings.world_info_depth).toBe(4);
        expect(native.world_info_settings.world_info.globalSelect).toEqual([]);

        const global = scrubMultihogGlobal({
            routerHistory: [1], chatStates: { old: {} }, activeRouterKeys: ['NPC:1'],
            locationImages: true, npcPortraits: true, routerSystemPromptTemplate: 'keep',
        });
        expect(global.routerHistory).toBeUndefined();
        expect(global.chatStates).toBeUndefined();
        expect(global.activeRouterKeys).toBeUndefined();
        expect(global.locationImages).toBe(true);
        expect(global.npcPortraits).toBe(true);
        expect(global.routerSystemPromptTemplate).toBe('keep');
    });

    it('defaults to a non-mutating dry run and requires the exact user', async () => {
        const fixture = makeFixture();
        try {
            await main(['--user', 'default-user', '--data-root', fixture.dataRoot]);
            expect(fs.existsSync(path.join(fixture.userRoot, 'characters', 'npc.png'))).toBe(true);
            expect(() => buildResetPlan({ dataRoot: fixture.dataRoot, user: 'someone-else' })).toThrow(/restricted/);
            await expect(main([
                '--execute', '--user', 'default-user', '--data-root', fixture.dataRoot, '--confirm', 'wrong',
            ])).rejects.toThrow(/PURGE-default-user-CONTENT/);
        } finally {
            fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
        }
    });

    it('rejects a junction inside an allowlisted deletion tree', () => {
        const fixture = makeFixture();
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-outside-'));
        try {
            fs.symlinkSync(outside, path.join(fixture.userRoot, 'characters', 'escape'), 'junction');
            expect(() => buildResetPlan({ dataRoot: fixture.dataRoot, user: 'default-user' })).toThrow(/reparse point/i);
        } finally {
            fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    it('deletes content, retains settings, compacts databases, and creates a verified blank lorebook', async () => {
        const fixture = makeFixture();
        try {
            const plan = buildResetPlan({ dataRoot: fixture.dataRoot, user: 'default-user' });
            const result = await executeReset(plan);
            expect(result.quickCheck).toEqual(['ok']);
            expect(fs.existsSync(path.join(fixture.userRoot, 'characters'))).toBe(false);
            expect(fs.existsSync(path.join(fixture.userRoot, 'user', 'files'))).toBe(false);
            expect(fs.readFileSync(path.join(fixture.userRoot, 'content.log'), 'utf8')).toBe('seeded');
            expect(fs.existsSync(path.join(fixture.userRoot, 'secrets.json'))).toBe(true);
            expect(fs.existsSync(path.join(fixture.userRoot, 'extensions'))).toBe(true);
            expect(fs.existsSync(result.backupPath)).toBe(true);
            expect(fs.readdirSync(path.dirname(result.backupPath))).toEqual([path.basename(result.backupPath)]);
            expect(fs.existsSync(path.join(fixture.userRoot, 'user-state.sqlite3'))).toBe(true);
            expect(fs.existsSync(path.join(fixture.userRoot, 'app-state.sqlite3'))).toBe(false);
            expect(fs.readdirSync(path.join(fixture.userRoot, 'worlds'))).toEqual([]);

            const database = new DatabaseSync(path.join(fixture.userRoot, 'user-state.sqlite3'), { readOnly: true });
            try {
                const rows = database.prepare('SELECT document_type, payload FROM documents ORDER BY document_type').all();
                expect(rows.map(row => row.document_type)).toEqual(['multihog-global', 'native-settings']);
                const native = JSON.parse(rows.find(row => row.document_type === 'native-settings').payload);
                const global = JSON.parse(rows.find(row => row.document_type === 'multihog-global').payload);
                expect(native.active_character).toBe('');
                expect(native.extension_settings.rpg_tracker).toBeUndefined();
                expect(native.extension_settings.keep).toBe(true);
                expect(global.routerHistory).toBeUndefined();
                expect(global.routerSystemPromptTemplate).toBe('keep');
                expect(database.prepare(`SELECT count(*) AS count FROM sqlite_master
                    WHERE type = 'table' AND name = 'checkpoints'`).get().count).toBe(0);
                expect(database.prepare('SELECT count(*) AS count FROM write_receipts').get().count).toBe(0);
            } finally {
                database.close();
            }
        } finally {
            fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
        }
    });

    it('purges content from an already unified database instead of scrubbing only a retired split file', async () => {
        const fixture = makeFixture();
        const directories = { root: fixture.userRoot, chats: path.join(fixture.userRoot, 'chats'),
            groupChats: path.join(fixture.userRoot, 'group chats'), groups: path.join(fixture.userRoot, 'groups'),
            worlds: path.join(fixture.userRoot, 'worlds') };
        let app;
        let lore;
        let chats;
        try {
            await executeReset(buildResetPlan({ dataRoot: fixture.dataRoot, user: 'default-user' }));
            for (const directory of [directories.chats, directories.groupChats, directories.groups, directories.worlds]) {
                fs.mkdirSync(directory, { recursive: true });
            }
            app = new AppStateRepository(fixture.userRoot);
            app.setMetadata('migration-manifest', JSON.stringify({ version: 1, sourceFile: 'settings.json' }));
            app.setMetadata('unified-migration', JSON.stringify({ completedAt: Date.now() }));
            app.setMetadata('unified-app-imported', JSON.stringify({ importedAt: Date.now() }));
            app.setMetadata('unified-lore-imported', String(Date.now()));
            lore = new LorebookRepository(fixture.userRoot, { worldsDirectory: directories.worlds, importExisting: false });
            chats = new ChatStateRepository(directories, { importExisting: false });
            const created = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Must vanish',
                messages: [{ mes: 'secret campaign content' }], mutationId: 'reset-chat' });
            app.commitDocument({ type: 'multihog-campaign', key: created.chatId, value: { currentMemo: 'secret' },
                expectedRevision: 0, mutationId: 'reset-campaign' });
            lore.replaceBook('Must vanish', { entries: { 0: { uid: 0, key: ['secret'], content: 'secret' } } });
            chats.close(); chats = null;
            lore.close(); lore = null;
            app.close(); app = null;

            await executeReset(buildResetPlan({ dataRoot: fixture.dataRoot, user: 'default-user' }));
            const database = new DatabaseSync(path.join(fixture.userRoot, 'user-state.sqlite3'), { readOnly: true });
            try {
                expect(database.prepare('SELECT count(*) AS count FROM chats').get().count).toBe(0);
                expect(database.prepare('SELECT count(*) AS count FROM lorebooks').get().count).toBe(0);
                expect(database.prepare(`SELECT count(*) AS count FROM documents
                    WHERE document_type = 'multihog-campaign'`).get().count).toBe(0);
                for (const key of ['migration-manifest', 'unified-migration', 'unified-app-imported', 'unified-lore-imported']) {
                    expect(database.prepare('SELECT value FROM app_metadata WHERE key = ?').get(key)?.value).toBeTruthy();
                }
                expect(database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
            } finally { database.close(); }
        } finally {
            chats?.close(); lore?.close(); app?.close();
            fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
        }
    });
});
