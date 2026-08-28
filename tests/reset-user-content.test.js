import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
        CREATE TABLE write_receipts (document_type TEXT, document_key TEXT, mutation_id TEXT);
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
    database.prepare('INSERT INTO write_receipts VALUES (?, ?, ?)').run('multihog-campaign', 'chat-1', 'm');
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
        expect(global.routerHistory).toEqual([]);
        expect(global.chatStates).toEqual({});
        expect(global.activeRouterKeys).toEqual([]);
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
            expect(fs.existsSync(path.join(fixture.userRoot, 'lorebooks.sqlite3'))).toBe(true);
            expect(fs.readdirSync(path.join(fixture.userRoot, 'worlds'))).toEqual([]);

            const database = new DatabaseSync(path.join(fixture.userRoot, 'app-state.sqlite3'), { readOnly: true });
            try {
                const rows = database.prepare('SELECT document_type, payload FROM documents ORDER BY document_type').all();
                expect(rows.map(row => row.document_type)).toEqual(['multihog-global', 'native-settings']);
                const native = JSON.parse(rows.find(row => row.document_type === 'native-settings').payload);
                const global = JSON.parse(rows.find(row => row.document_type === 'multihog-global').payload);
                expect(native.active_character).toBe('');
                expect(native.extension_settings.rpg_tracker).toBeUndefined();
                expect(native.extension_settings.keep).toBe(true);
                expect(global.routerHistory).toEqual([]);
                expect(global.routerSystemPromptTemplate).toBe('keep');
                expect(database.prepare('SELECT count(*) AS count FROM checkpoints').get().count).toBe(0);
                expect(database.prepare('SELECT count(*) AS count FROM write_receipts').get().count).toBe(0);
            } finally {
                database.close();
            }
        } finally {
            fs.rmSync(fixture.tempRoot, { recursive: true, force: true });
        }
    });
});
