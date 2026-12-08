import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LorebookRepository } from '../src/lorebooks/repository.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { readEntryFields, renderEntityFields, splitEmbeddedCore } from '../src/lorebooks/entity-fields.js';
import { changeLoreHistory } from './lore-history-intent.js';

describe('relational entity fields (entry_fields) and FTS', () => {
    let root;
    let dirs;
    let lore;

    const commit = (operations, scopeId = 'camp-1') => lore.commitEntries({
        scopeId, mutationId: crypto.randomUUID(), operations,
    });

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-fields-'));
        dirs = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
        lore = new LorebookRepository(root, { worldsDirectory: dirs.worlds, importExisting: false });
    });

    afterEach(() => {
        lore?.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('stores ordered entity_fields separately from chronicle text and indexes them in FTS5', () => {
        const res = commit([{
            op: 'create',
            book: 'Campaign_NPCs',
            category: 'NPC',
            label: 'Sera',
            keys: ['Sera', 'Harbormaster'],
            fields: {
                Species: 'Half-Elf',
                Body: 'Weathered mariner in oilskin coat.',
                'Worn Equipment': 'Brass sextant',
            },
            content: '[Day 1] Met the party at Pier Four.',
        }]);
        const id = res.created[0].id;
        const [entry] = lore.readEntries([id]);
        expect(entry.entry.content).toBe('[Day 1] Met the party at Pier Four.');
        expect(entry.fields).toEqual([
            { key: 'Species', value: 'Half-Elf' },
            { key: 'Body', value: 'Weathered mariner in oilskin coat.' },
            { key: 'Worn Equipment', value: 'Brass sextant' },
        ]);
        expect(entry.renderedCore).toBe(renderEntityFields(entry.fields));

        // FTS finds field content cleanly without storing [CORE] markers in entries.content.
        expect(lore.searchEntries('Half-Elf', { scopeId: 'camp-1' })[0]).toMatchObject({ id, label: 'Sera' });
        expect(lore.searchEntries('sextant', { scopeId: 'camp-1' })[0].excerpt).toContain('Brass sextant');

        // Rejects raw [CORE] markers in direct commitEntries operations.
        expect(() => commit([{ op: 'replace', id, content: '[CORE]Forged[/CORE]' }])).toThrow(/entry_fields/);
        expect(() => commit([{ op: 'append', id, content: '[CORE]Forged[/CORE]' }])).toThrow(/entry_fields/);

        // Parameterized setFields patch updates one key in-place without disturbing chronicle or other keys.
        commit([{ op: 'setFields', id, patch: { 'Worn Equipment': 'Iron lantern', Temperament: 'Guarded' } }]);
        const [updated] = lore.readEntries([id]);
        expect(updated.entry.content).toBe('[Day 1] Met the party at Pier Four.');
        expect(updated.fields).toEqual([
            { key: 'Species', value: 'Half-Elf' },
            { key: 'Body', value: 'Weathered mariner in oilskin coat.' },
            { key: 'Worn Equipment', value: 'Iron lantern' },
            { key: 'Temperament', value: 'Guarded' },
        ]);
        expect(lore.searchEntries('lantern', { scopeId: 'camp-1' })[0].id).toBe(id);
        expect(lore.searchEntries('sextant', { scopeId: 'camp-1' })).toEqual([]);
        expect(lore.verifySearchIndex()).toBe(true);

        // Undo and redo restore entity_fields atomically.
        changeLoreHistory(lore, 'undo', 'camp-1');
        expect(lore.readEntries([id])[0].fields.find(item => item.key === 'Worn Equipment').value).toBe('Brass sextant');
        changeLoreHistory(lore, 'redo', 'camp-1');
        expect(lore.readEntries([id])[0].fields.find(item => item.key === 'Worn Equipment').value).toBe('Iron lantern');
    });

    test('imports and startup-upgrades legacy [CORE] blocks losslessly into entry_fields', () => {
        lore.replaceBook('Legacy_NPCs', {
            entries: {
                0: {
                    uid: 0,
                    comment: 'Corin',
                    key: ['Corin'],
                    content: '[CORE]\nSpecies: Human\nPersonality: Patient\n[/CORE]\n[Day 1] Joined.',
                    extensions: { rpgCategory: 'NPC' },
                },
            },
        }, { scopeId: 'camp-1' });
        const id = lore.catalog({ scopeId: 'camp-1' })[0].id;
        const [read] = lore.readEntries([id]);
        expect(read.entry.content).toBe('[Day 1] Joined.');
        expect(read.fields).toEqual([
            { key: 'Species', value: 'Human' },
            { key: 'Personality', value: 'Patient' },
        ]);

        // Simulated direct legacy DB row is upgraded on next LorebookRepository open.
        lore.database.prepare('UPDATE entries SET content = ? WHERE public_id = ?')
            .run('[CORE]\nSpecies: Dwarf\n[/CORE]\nChronicle survives.', id);
        lore.database.prepare('DELETE FROM entry_fields').run();
        lore.close();
        lore = new LorebookRepository(root, { worldsDirectory: dirs.worlds, importExisting: false });
        const [reopened] = lore.readEntries([id]);
        expect(reopened.entry.content).toBe('Chronicle survives.');
        expect(reopened.fields).toEqual([{ key: 'Species', value: 'Dwarf' }]);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test('branch cloning copies and isolates entry_fields', () => {
        lore.close();
        const app = new AppStateRepository(root);
        const chats = new ChatStateRepository(dirs, { importExisting: false, reconcileProjections: false });
        lore = new LorebookRepository(root, { worldsDirectory: dirs.worlds, importExisting: false });
        const multihog = new MultihogRepository(root);
        try {
            const source = chats.createChat({ kind: 'character', ownerKey: 'hero', name: 'Source', mutationId: 'src',
                messages: [{ is_user: true, mes: 'Hi' }, { is_user: false, name: 'Narrator', mes: 'Sera arrives.' }] });
            const messages = chats.getChat(source.chatId).messages;
            const id = commit([{
                op: 'create', book: 'People', category: 'NPC', label: 'Sera',
                fields: { Body: 'Original branch coat.' }, content: 'Met at dusk.',
            }], source.chatId).created[0].id;
            const branched = chats.branchChat({
                sourceChatId: source.chatId, throughMessageId: messages[1].message_id,
                targetChatId: crypto.randomUUID(), name: 'Branch B',
                expectedRevision: source.revision, loadToken: source.loadToken, mutationId: 'branch-b',
            });
            const branchId = lore.catalog({ scopeId: branched.chatId })[0].id;
            expect(branchId).not.toBe(id);
            commit([{ op: 'setFields', id: branchId, patch: { Body: 'Branch B scarred cloak.' } }], branched.chatId);
            expect(lore.readEntries([branchId])[0].fields).toEqual([{ key: 'Body', value: 'Branch B scarred cloak.' }]);
            expect(lore.readEntries([id])[0].fields).toEqual([{ key: 'Body', value: 'Original branch coat.' }]);
        } finally {
            multihog.close();
            chats.close();
            lore.close();
            lore = null;
            app.close();
        }
    });
});
