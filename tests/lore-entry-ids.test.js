import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
import { reserveLoreEntryIds, loreEntryHighWater } from '../src/lorebooks/entry-ids.js';

describe('recovery-owned lore ID high-water mark', () => {
    let directories, app, chats, lore;
    const scopeId = 'campaign';
    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
    }
    function close() { chats?.close(); chats = null; lore?.close(); lore = null; app?.close(); app = null; }
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-id-sequence-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function create(mutationId) {
        return lore.commitEntries({ scopeId, mutationId, operations: [{ op: 'create', book: 'People',
            category: 'NPC', label: mutationId, content: 'A person.' }] }).created[0].id;
    }

    test('deleted acknowledged IDs stay reserved after corrupt-primary recovery', async () => {
        await maintainRecoveryBases(chats);
        const original = create('first');
        lore.commitEntries({ scopeId, mutationId: 'delete', operations: [{ op: 'delete', id: original }] });
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable database');
        recoverUserStateDatabase(directories); open();
        const next = create('second');
        expect(Number(next.split(':')[1])).toBeGreaterThan(Number(original.split(':')[1]));
        expect(lore.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('historical reservations advance normal allocation without requiring live entry rows', () => {
        lore.database.exec('BEGIN IMMEDIATE');
        const reserved = reserveLoreEntryIds(lore.database, 3);
        lore.database.exec('COMMIT');
        const next = create('after-reservations');
        expect(Number(next.split(':')[1])).toBe(reserved[2] + 1);
    });

    test('a rolled-back reservation does not consume acknowledged IDs', () => {
        lore.database.exec('BEGIN IMMEDIATE');
        reserveLoreEntryIds(lore.database, 100);
        lore.database.exec('ROLLBACK');
        expect(loreEntryHighWater(lore.database)).toBe(0);
        expect(create('first')).toBe('NPC:1');
    });

    test('direct SQL insertion reserves its number even after deletion', () => {
        create('first');
        const source = lore.database.prepare('SELECT * FROM entries LIMIT 1').get();
        lore.database.prepare(`INSERT INTO entries(id, public_id, id_prefix, lorebook_id, uid, category,
            label, normalized_label, content, extra_json, created_at, updated_at)
            VALUES (100, 'NPC:100', 'NPC', ?, 100, 'NPC', 'Direct', 'direct', '', '{}', 1, 1)`).run(source.lorebook_id);
        lore.database.prepare('DELETE FROM entries WHERE id = 100').run();
        expect(loreEntryHighWater(lore.database)).toBe(100);
        expect(create('next')).toBe('NPC:101');
    });
});
