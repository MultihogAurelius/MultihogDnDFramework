import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { loadArchitectSites, persistArchitectMap } from '../src/multihog/map-architect-persist.js';
import { extractDungeonMapSection, parseDungeonMapDocument } from '../public/scripts/extensions/multihog/dungeon-reality.js';

describe('scoped Map Architect row persistence', () => {
    let root, app, lore;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-map-architect-'));
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root);
    });
    afterEach(() => { lore.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const document = (site, kind = 'DUNGEON') => ({ version: 3, site, kind,
        areas: [{ id: 'landing', name: 'Landing', knowledge: 'KNOWN', geometry: ['Stone floor.'], connections: [] }], assets: [] });
    function seed(book, site, scopeId = 'campaign') {
        const saved = lore.replaceBook(book, { entries: { 0: { uid: 0, comment: site, key: [site],
            content: `[CORE]\n${site}\n[/CORE]\n[MAP]\n${JSON.stringify(document(site, site === 'Cellar' ? 'INTERIOR' : 'DUNGEON'))}\n[/MAP]`,
            customField: { retained: true }, disable: false, extensions: { rpgCategory: 'LOC', custom: 'keep' } } } }, { scopeId });
        return saved.data.entries[0].extensions.multihogStableId;
    }

    test('a foreign book with the preferred name is never adopted, and prefix-free creation works', () => {
        seed('Locations', 'Foreign map', 'foreign');
        const before = lore.getBook('Locations');
        const inspected = loadArchitectSites(lore, 'campaign');
        expect(inspected.bookName).toBe('Locations (2)');
        expect(inspected.sites).toEqual({});
        const saved = persistArchitectMap({ lore, scopeId: 'campaign', siteRoot: 'New Hall',
            mapDocument: document('New Hall'), inspected });
        expect(saved.entryId).toMatch(/^LOC:/);
        expect(saved.bookName).toBe('Locations (2)');
        expect(lore.readEntries([saved.entryId])[0].entry.disable).toBe(false);
        expect(lore.getBook('Locations')).toEqual(before);
        expect(lore.listScopeBooks('campaign')).toEqual(['Locations (2)']);
    });

    test('cross-book hosting preserves immutable IDs and unknown fields while rebasing descendants atomically', () => {
        const hostId = seed('Human-readable atlas', 'Old Hall');
        const childId = seed('Another atlas', 'Cellar');
        lore.replaceBook('Chronicles', { entries: { 0: { uid: 0, comment: 'Cellar :: Alcove',
            key: ['alcove'], content: 'An old cache.', customField: 'retain', extensions: { rpgCategory: 'LOC' } } } }, { scopeId: 'campaign' });
        const descendantId = lore.getBook('Chronicles').entries[0].extensions.multihogStableId;
        lore.replaceBook('People', { entries: { 0: { uid: 0, comment: 'Cellar :: Rival', key: ['Rival'],
            content: 'Not a location.', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: 'campaign' });
        const people = lore.getBook('People');
        const inspected = loadArchitectSites(lore, 'campaign');
        const saved = persistArchitectMap({ lore, scopeId: 'campaign', siteRoot: 'Cellar', mapDocument: document('Cellar', 'INTERIOR'),
            inspected, hostContext: { hostEntryId: hostId, hostSite: 'Old Hall', hostAreaId: 'landing',
                expectedAssetKind: 'SUBINTERIOR', peerSite: 'Old Hall :: Landing :: Cellar', peerDepth: 2, explicit: true,
                briefDescription: 'A cellar below the hall.' } });
        expect(saved.entryId).toBe(childId);
        const child = lore.readEntries([childId])[0].entry;
        expect(child.comment).toBe('Old Hall :: Landing :: Cellar');
        expect(child.customField).toEqual({ retained: true });
        expect(child.extensions.custom).toBe('keep');
        expect(child.disable).toBe(false);
        const host = lore.readEntries([hostId])[0].entry;
        const map = parseDungeonMapDocument(extractDungeonMapSection(host.content), 'Old Hall').document;
        expect(map.assets.some(asset => asset.name === 'Cellar' && asset.kind === 'SUBINTERIOR')).toBe(true);
        expect(lore.readEntries([descendantId])[0].entry).toMatchObject({
            comment: 'Old Hall :: Landing :: Cellar :: Alcove', customField: 'retain' });
        expect(lore.listHistory('campaign')).toHaveLength(1);
        expect(lore.getBook('People')).toEqual(people);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test('stale inspection rolls back child creation and preserves a hand-edited host', () => {
        const hostId = seed('Atlas', 'Old Hall');
        const inspected = loadArchitectSites(lore, 'campaign');
        const edited = lore.getBook('Atlas'); edited.entries[0].content += '\nKeep the hand edit.';
        lore.replaceBook('Atlas', edited, { expectedRevision: lore.getBookRevision('Atlas') });
        const before = lore.getBook('Atlas');
        expect(() => persistArchitectMap({ lore, scopeId: 'campaign', siteRoot: 'Cellar',
            mapDocument: document('Cellar', 'INTERIOR'), inspected,
            hostContext: { hostEntryId: hostId, hostSite: 'Old Hall', hostAreaId: 'landing',
                expectedAssetKind: 'SUBINTERIOR', peerSite: 'Old Hall :: Landing :: Cellar', peerDepth: 2, explicit: true } }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.getBook('Atlas')).toEqual(before);
        expect(lore.catalog({ scopeId: 'campaign' })).toHaveLength(1);
        expect(lore.listHistory('campaign')).toHaveLength(0);
    });

    test('duplicate roots in one book or multiple books fail closed', () => {
        seed('Atlas', 'Old Hall');
        const duplicate = lore.getBook('Atlas');
        duplicate.entries[1] = { ...duplicate.entries[0], uid: 1 };
        lore.replaceBook('Atlas', duplicate);
        expect(() => loadArchitectSites(lore, 'campaign')).toThrow(expect.objectContaining({ code: 'MAP_SITE_AMBIGUOUS' }));
        seed('Other atlas', 'Old Hall');
        expect(() => loadArchitectSites(lore, 'campaign')).toThrow(expect.objectContaining({ code: 'MAP_SITE_AMBIGUOUS' }));
    });

    test('a book created in another scope while the provider runs cannot be adopted', () => {
        const inspected = loadArchitectSites(lore, 'campaign');
        seed('Locations', 'Foreign map', 'foreign');
        const before = lore.getBook('Locations');
        expect(() => persistArchitectMap({ lore, scopeId: 'campaign', siteRoot: 'New Hall',
            mapDocument: document('New Hall'), inspected }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.getBook('Locations')).toEqual(before);
        expect(lore.listScopeBooks('campaign')).toEqual([]);
    });
});
