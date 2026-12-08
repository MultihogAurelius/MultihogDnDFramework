import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AppStateRepository } from '../src/app-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { resolveLocationEntry } from '../public/scripts/extensions/multihog/location-resolver.js';
import { changeLoreHistory } from './lore-history-intent.js';

const siteDoc = (site, kind = 'DUNGEON', areaName = 'Hall') => ({
    version: 3,
    site,
    kind,
    areas: [{ id: 'entry', name: areaName, knowledge: 'KNOWN', geometry: ['Stone hall.'], connections: [] }],
    assets: [],
});

describe('relational location tree and hosting FKs', () => {
    let root;
    let dirs;
    let lore;

    const commit = (operations, scopeId = 'camp-1') => lore.commitEntries({
        scopeId, mutationId: crypto.randomUUID(), operations,
    });

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-loctree-'));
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

    test('parent_id reparenting and rename derive paths across books without modifying children', () => {
        const res = commit([
            { op: 'create', book: 'Places', category: 'LOC', label: 'Riverton', content: 'A town.',
                map: { document: siteDoc('Riverton', 'SETTLEMENT', 'Docks') } },
            { op: 'create', book: 'Places', category: 'LOC', label: 'Oakvale', content: 'Another town.',
                map: { document: siteDoc('Oakvale', 'SETTLEMENT', 'Market') } },
            { op: 'create', book: 'Interiors', category: 'LOC', label: 'Cellar', parentId: '$created:0', content: 'A cellar.',
                map: {
                    document: { ...siteDoc('Cellar', 'INTERIOR'), hostSite: 'Riverton', hostBrief: 'Below Docks.' },
                    hosting: { hostEntryId: '$created:0', hostAreaId: 'entry' },
                } },
            { op: 'create', book: 'Rooms', category: 'LOC', label: 'Alcove', parentId: '$created:2', content: 'Hidden niche.' },
        ]);
        const [riverton, oakvale, cellar, alcove] = res.created.map(item => item.id);
        expect(lore.readEntries([cellar])[0]).toMatchObject({ parentId: riverton, path: 'Riverton :: Docks :: Cellar' });
        expect(lore.readEntries([alcove])[0]).toMatchObject({ parentId: cellar, path: 'Riverton :: Docks :: Cellar :: Alcove' });
        expect(lore.getMap(cellar).document).toMatchObject({ site: 'Riverton :: Docks :: Cellar', hostSite: 'Riverton' });

        // Rename Oakvale and reparent Cellar in one commit: Alcove row is untouched!
        const alcoveBefore = lore.readEntries([alcove])[0];
        commit([
            { op: 'patch', id: oakvale, label: 'New Oakvale' },
            { op: 'patch', id: cellar, parentId: oakvale },
            { op: 'setMap', id: cellar,
                document: { ...siteDoc('Cellar', 'INTERIOR'), hostSite: 'New Oakvale', hostBrief: 'Below Market.' },
                hosting: { hostEntryId: oakvale, hostAreaId: 'entry' } },
        ]);
        const alcoveAfter = lore.readEntries([alcove])[0];
        expect(alcoveAfter.revision).toBe(alcoveBefore.revision);
        expect(alcoveAfter.path).toBe('New Oakvale :: Market :: Cellar :: Alcove');
        expect(lore.getMap(cellar).document).toMatchObject({ site: 'New Oakvale :: Market :: Cellar', hostSite: 'New Oakvale' });

        // Duplicate leaf labels are allowed under distinct parents, rejected under same parent.
        commit([
            { op: 'create', book: 'Places', category: 'LOC', label: 'Tavern', parentId: riverton, content: 'R tavern.' },
            { op: 'create', book: 'Places', category: 'LOC', label: 'Tavern', parentId: oakvale, content: 'O tavern.' },
        ]);
        expect(() => commit([
            { op: 'create', book: 'Places', category: 'LOC', label: 'Tavern', parentId: riverton, content: 'Dup.' },
        ])).toThrow(/already exists/);

        // Footer resolver resolves readable footer text directly to canonical entry ID.
        const locs = lore.catalog({ scopeId: 'camp-1' }).filter(row => row.category === 'LOC');
        expect(resolveLocationEntry('New Oakvale :: Market :: Cellar :: Alcove', locs)).toMatchObject({ id: alcove });
        expect(resolveLocationEntry('Riverton :: Tavern', locs)).toMatchObject({ label: 'Tavern', parentId: riverton });
        expect(resolveLocationEntry('New Oakvale :: Tavern', locs)).toMatchObject({ label: 'Tavern', parentId: oakvale });
    });

    test('enforces cycle rejection, RESTRICT on orphan delete, and max hosted depth 3', () => {
        const res = commit([
            { op: 'create', book: 'Places', category: 'LOC', label: 'City', content: 'L1',
                map: { document: siteDoc('City', 'SETTLEMENT', 'Gate') } },
            { op: 'create', book: 'Places', category: 'LOC', label: 'Keep', parentId: '$created:0', content: 'L2',
                map: { document: { ...siteDoc('Keep', 'DUNGEON', 'Hall'), hostSite: 'City', hostBrief: 'By Gate.' },
                    hosting: { hostEntryId: '$created:0', hostAreaId: 'entry' } } },
            { op: 'create', book: 'Places', category: 'LOC', label: 'Crypt', parentId: '$created:1', content: 'L3',
                map: { document: { ...siteDoc('Crypt', 'DUNGEON', 'Vault'), hostSite: 'Keep', hostBrief: 'Below Hall.' },
                    hosting: { hostEntryId: '$created:1', hostAreaId: 'entry' } } },
            { op: 'create', book: 'Places', category: 'LOC', label: 'Pit', parentId: '$created:2', content: 'L4 candidate' },
        ]);
        const [city, keep, crypt, pit] = res.created.map(item => item.id);
        expect(() => commit([{ op: 'patch', id: city, parentId: crypt }])).toThrow(/cycle/i);
        expect(() => commit([{ op: 'patch', id: city, parentId: city }])).toThrow(/own parent/i);
        expect(() => commit([{ op: 'delete', id: keep }])).toThrow(/FOREIGN KEY/);
        expect(() => commit([{
            op: 'setMap', id: pit,
            document: { ...siteDoc('Pit', 'DUNGEON'), hostSite: 'Crypt', hostBrief: 'Below Vault.' },
            hosting: { hostEntryId: crypt, hostAreaId: 'entry' },
        }])).toThrow(/3 mapped levels/);

        // Undo & redo restore parent_id and host_entry_id FKs cleanly.
        commit([{ op: 'patch', id: pit, parentId: city }]);
        expect(lore.readEntries([pit])[0].parentId).toBe(city);
        changeLoreHistory(lore, 'undo', 'camp-1');
        expect(lore.readEntries([pit])[0].parentId).toBe(crypt);
        changeLoreHistory(lore, 'redo', 'camp-1');
        expect(lore.readEntries([pit])[0].parentId).toBe(city);

        // Deleting children + parents together succeeds at COMMIT.
        commit([{ op: 'delete', id: pit }, { op: 'delete', id: crypt }, { op: 'delete', id: keep }, { op: 'delete', id: city }]);
        expect(lore.catalog({ scopeId: 'camp-1' })).toEqual([]);
    });

    test('chat branching clones and isolates parent_id and host_entry_id FKs', () => {
        lore.close();
        lore = null;
        const app = new AppStateRepository(root);
        const chats = new ChatStateRepository(dirs, { importExisting: false, reconcileProjections: false });
        lore = new LorebookRepository(root, { worldsDirectory: dirs.worlds, importExisting: false });
        const multihog = new MultihogRepository(root);
        try {
            const source = chats.createChat({ kind: 'character', ownerKey: 'hero', name: 'Source', mutationId: 'src',
                messages: [{ is_user: true, mes: 'Hi' }, { is_user: false, name: 'Narrator', mes: 'At the cellar.' }] });
            const messages = chats.getChat(source.chatId).messages;
            const res = commit([
                { op: 'create', book: 'Places', category: 'LOC', label: 'Town', content: 'A',
                    map: { document: siteDoc('Town', 'SETTLEMENT', 'Square') } },
                { op: 'create', book: 'Places', category: 'LOC', label: 'Cellar', parentId: '$created:0', content: 'B',
                    map: { document: { ...siteDoc('Cellar', 'INTERIOR'), hostSite: 'Town', hostBrief: 'Under Square.' },
                        hosting: { hostEntryId: '$created:0', hostAreaId: 'entry' } } },
            ], source.chatId);
            const [town, cellar] = res.created.map(item => item.id);
            const branched = chats.branchChat({
                sourceChatId: source.chatId,
                throughMessageId: messages[1].message_id,
                targetChatId: crypto.randomUUID(),
                name: 'Fork',
                expectedRevision: source.revision,
                loadToken: source.loadToken,
                mutationId: 'fork-1',
            });
            const branchLocs = lore.catalog({ scopeId: branched.chatId });
            const branchTown = branchLocs.find(r => r.label === 'Town');
            const branchCellar = branchLocs.find(r => r.label === 'Cellar');
            expect(branchTown.id).not.toBe(town);
            expect(branchCellar.id).not.toBe(cellar);
            expect(branchCellar.parentId).toBe(branchTown.id);
            expect(lore.getMap(branchCellar.id)).toMatchObject({ hostEntryId: branchTown.id, hostAreaId: 'entry',
                document: { site: 'Town :: Square :: Cellar', hostSite: 'Town' } });
            // Mutating branch root label does not leak into source branch.
            commit([{ op: 'patch', id: branchTown.id, label: 'ForkTown' }], branched.chatId);
            expect(lore.readEntries([branchCellar.id])[0].path).toBe('ForkTown :: Square :: Cellar');
            expect(lore.readEntries([cellar])[0].path).toBe('Town :: Square :: Cellar');
        } finally {
            multihog.close();
            chats.close();
            lore?.close();
            lore = null;
            app.close();
        }
    });
});
