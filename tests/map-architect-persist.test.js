import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { loadArchitectSites, persistArchitectMap } from '../src/multihog/map-architect-persist.js';
import { extractDungeonMapSection, parseDungeonMapDocument } from '../public/scripts/extensions/multihog/dungeon-reality.js';
import { resolveArchitectInclusions, architectInclusionErrors } from '../src/multihog/map-architect-inclusions.js';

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
        const childRead = lore.readEntries([childId])[0];
        const child = childRead.entry;
        expect(childRead).toMatchObject({ parentId: hostId, path: 'Old Hall :: Landing :: Cellar' });
        expect(child.comment).toBe('Cellar');
        expect(child.customField).toEqual({ retained: true });
        expect(child.extensions.custom).toBe('keep');
        expect(child.disable).toBe(false);
        const host = lore.getMap(hostId);
        expect(host.document.assets.some(asset => asset.name === 'Cellar' && asset.kind === 'SUBINTERIOR')).toBe(true);
        const descendantRead = lore.readEntries([descendantId])[0];
        expect(descendantRead).toMatchObject({
            parentId: childId,
            path: 'Old Hall :: Landing :: Cellar :: Alcove',
            entry: { comment: 'Alcove', customField: 'retain' },
        });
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
        lore.commitEntries({ scopeId: 'campaign', mutationId: 'dup-root', operations: [
            { op: 'create', book: 'Atlas', category: 'LOC', label: 'Old Hall Duplicate',
                fields: { Overview: 'Second Hall.' }, content: '',
                keys: ['Old Hall'], map: { document: document('Old Hall') } },
        ] });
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

    function settlement() {
        return { ...document('Riverton', 'SETTLEMENT'), assets: [
            { id: 'hall', name: 'Old Hall', kind: 'SUBDUNGEON', location: 'landing', state: 'ACTIVE', knowledge: 'KNOWN', detail: 'A hall.' },
            { id: 'cellar', name: 'Cellar', kind: 'SUBINTERIOR', location: 'landing', state: 'ACTIVE', knowledge: 'KNOWN', detail: 'A cellar.' },
        ] };
    }

    test('settlement absorption atomically rebases exact cross-book peers and only location descendants', () => {
        const hall = seed('Atlas', 'Old Hall');
        const cellar = seed('Buildings', 'Cellar');
        lore.replaceBook('Details', { entries: {
            0: { uid: 0, comment: 'Cellar :: Cache', content: 'Keep.', extensions: { rpgCategory: 'LOC' } },
            1: { uid: 1, comment: 'Cellar :: Rival', content: 'Not a location.', extensions: { rpgCategory: 'NPC' } },
        } }, { scopeId: 'campaign' });
        const inspected = loadArchitectSites(lore, 'campaign');
        const includeManifest = resolveArchitectInclusions(['Old Hall', 'Cellar'], inspected.sites, { kind: 'SETTLEMENT' });
        expect(architectInclusionErrors(settlement(), includeManifest)).toEqual([]);
        const saved = persistArchitectMap({ lore, scopeId: 'campaign', siteRoot: 'Riverton',
            mapDocument: settlement(), inspected, includeManifest });
        expect(saved.entryId).not.toBe(hall);
        const hallRow = lore.readEntries([hall])[0];
        expect(hallRow).toMatchObject({ parentId: saved.entryId, path: 'Riverton :: Landing :: Old Hall', entry: { comment: 'Old Hall', disable: false } });
        const childRow = lore.readEntries([cellar])[0];
        const child = childRow.entry;
        expect(childRow).toMatchObject({ parentId: saved.entryId, path: 'Riverton :: Landing :: Cellar' });
        expect(child).toMatchObject({ comment: 'Cellar', customField: { retained: true }, disable: false });
        expect(lore.getMap(cellar).document.hostSite).toBe('Riverton');
        const cacheId = lore.catalog({ scopeId: 'campaign' }).find(row => row.book === 'Details' && row.category === 'LOC').id;
        expect(lore.readEntries([cacheId])[0]).toMatchObject({ parentId: cellar, path: 'Riverton :: Landing :: Cellar :: Cache', entry: { comment: 'Cache' } });
        expect(lore.getBook('Details').entries[1].comment).toBe('Cellar :: Rival');
        expect(lore.listHistory('campaign')).toHaveLength(1);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test('a stale absorbed peer rolls back the new settlement and all other peer edits', () => {
        seed('Atlas', 'Old Hall'); seed('Buildings', 'Cellar');
        const inspected = loadArchitectSites(lore, 'campaign');
        const includeManifest = resolveArchitectInclusions(['Old Hall', 'Cellar'], inspected.sites, { kind: 'SETTLEMENT' });
        const edited = lore.getBook('Buildings'); edited.entries[0].content += '\nHand edit.';
        lore.replaceBook('Buildings', edited);
        const before = lore.getBook('Atlas');
        expect(() => persistArchitectMap({ lore, scopeId: 'campaign', siteRoot: 'Riverton',
            mapDocument: settlement(), inspected, includeManifest }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.getBook('Atlas')).toEqual(before);
        expect(lore.getBook('Buildings')).toEqual(edited);
        expect(lore.catalog({ scopeId: 'campaign' })).toHaveLength(2);
        expect(lore.listHistory('campaign')).toHaveLength(0);
    });

    test('absorption rejects inexact names, wrong hosts and missing or wrong-kind gateway assets', () => {
        seed('Atlas', 'Old Hall');
        const inspected = loadArchitectSites(lore, 'campaign');
        expect(() => resolveArchitectInclusions(['old hall'], inspected.sites, { kind: 'SETTLEMENT' })).toThrow();
        expect(() => resolveArchitectInclusions(['Old Hall'], inspected.sites, { kind: 'DUNGEON' })).toThrow();
        expect(() => resolveArchitectInclusions(['Old Hall'], inspected.sites, { kind: 'SETTLEMENT', existing: {} })).toThrow();
        const manifest = resolveArchitectInclusions(['Old Hall'], inspected.sites, { kind: 'SETTLEMENT' });
        expect(architectInclusionErrors({ assets: [] }, manifest)).toHaveLength(1);
        expect(architectInclusionErrors({ assets: [{ name: 'Old Hall', kind: 'BUILDING' }] }, manifest)).toHaveLength(1);
    });

    test('absorption refuses a peer subtree that would exceed the mapped-depth limit', () => {
        const sites = {};
        for (const [site, hostSite] of [['Hall', null], ['Hall :: Cellar', 'Hall'], ['Hall :: Cellar :: Vault', 'Hall :: Cellar']]) {
            sites[site] = { siteRoot: site, entryId: 'LOC:' + Object.keys(sites).length,
                mapChunks: [JSON.stringify({ ...document(site), ...(hostSite ? { hostSite, hostBrief: 'Exit to parent.' } : {}) })] };
        }
        expect(() => resolveArchitectInclusions(['Hall'], sites, { kind: 'SETTLEMENT' }))
            .toThrow('three mapped-level limit');
        delete sites['Hall :: Cellar :: Vault'];
        expect(resolveArchitectInclusions(['Hall'], sites, { kind: 'SETTLEMENT' })).toHaveLength(1);
        expect(() => resolveArchitectInclusions(['Hall :: Cellar'], sites, { kind: 'SETTLEMENT' })).toThrow('standalone');
    });
});
