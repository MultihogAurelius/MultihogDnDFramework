import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { collectScopedMappedSites, findScopedMappedSite, listScopedMappedDocuments,
    resolveScopedActiveMap, selectScopedMapBook } from '../src/state/scoped-map-context.js';
import { serializeDungeonMapDocument } from '../dungeon-reality.js';

function book(id, site, uid = 0) {
    return { entries: { [uid]: { uid, comment: site,
        extensions: { multihogStableId: id, rpgCategory: 'LOC' },
        content: `[CORE]\nKeep this lore\n[/CORE]\n[MAP]\n${serializeDungeonMapDocument({ version: 3, site,
            kind: 'INTERIOR', areas: [{ id: 'hall', name: 'Hall', knowledge: 'VISITED', geometry: ['A hall'], connections: [] }], assets: [] })}\n[/MAP]`,
    } } };
}

describe('immutable-scope map context', () => {
    it('resolves renamed books and colliding local UIDs without campaign-name inference', () => {
        const books = { 'Renamed Abbey': book('LOC:12', 'Abbey'), 'Harbour notes': book('LOC:20', 'Dock') };
        expect(resolveScopedActiveMap(books, 'Town :: Abbey :: Hall')).toMatchObject({ bookName: 'Renamed Abbey', uid: '0', entryId: 'LOC:12', siteRoot: 'Abbey' });
        expect(findScopedMappedSite(books, 'Dock')).toMatchObject({ bookName: 'Harbour notes', entryId: 'LOC:20' });
        expect(listScopedMappedDocuments(books)).toHaveLength(2);
        expect(resolveScopedActiveMap({ 'Another name': books['Renamed Abbey'] }, 'Abbey').entryId).toBe('LOC:12');
    });

    it('does not invent an active map outside the recorded sites', () => {
        expect(resolveScopedActiveMap({ Notes: book('LOC:1', 'Abbey') }, 'Forest')).toBeNull();
        expect(resolveScopedActiveMap({}, 'Abbey')).toBeNull();
    });

    it('fails closed on duplicate scoped roots rather than picking a book by order', () => {
        const books = { A: book('LOC:1', 'Abbey'), B: book('LOC:2', 'Abbey') };
        expect(() => collectScopedMappedSites(books)).toThrow('Ambiguous');
        expect(() => resolveScopedActiveMap(books, 'Abbey')).toThrow('Ambiguous');
        expect(() => selectScopedMapBook(books, 'Abbey')).toThrow('Ambiguous');
        expect(() => collectScopedMappedSites({ A: { entries: { ...books.A.entries, 1: books.B.entries[0] } } })).toThrow('Ambiguous');
    });

    it('selects hosting targets by compact IDs and rejects unsafe cross-book edits', () => {
        const books = { Notes: book('LOC:12', 'Abbey'), Other: book('LOC:20', 'Dock') };
        expect(selectScopedMapBook(books, 'Abbey')).toBe('Notes');
        expect(selectScopedMapBook(books, 'New cellar', ['LOC:12'])).toBe('Notes');
        expect(() => selectScopedMapBook(books, 'New cellar', ['LOC:12', 'LOC:20'])).toThrow('cross-book');
        expect(() => selectScopedMapBook(books, 'New cellar', ['LOC:99'])).toThrow('no longer exists');
        expect(selectScopedMapBook(books, 'New location')).toBeNull();
    });

    it('leaves supplied lore snapshots unchanged while resolving', () => {
        const books = { Notes: book('LOC:1', 'Abbey') };
        const before = JSON.stringify(books);
        resolveScopedActiveMap(books, 'Abbey');
        listScopedMappedDocuments(books);
        expect(JSON.stringify(books)).toBe(before);
    });

    it('keeps reads and compact-ID map removal off legacy capture and composite parsing', () => {
        const source = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
        expect(source).not.toContain('syncDungeonMapsToLocationLorebook');
        expect(source).not.toContain('entryUidFromCompositeId');
        const start = source.indexOf('export async function deleteDungeonMapFromLocationEntry');
        const end = source.indexOf('export async function loadActiveDungeonMapContext', start);
        expect(start).toBeGreaterThanOrEqual(0); expect(end).toBeGreaterThan(start);
        const deletion = source.slice(start, end);
        expect(deletion).toContain('isCompactLorebookId(raw)');
        expect(deletion).toContain('loadScopedLorebookSnapshots()');
        expect(deletion).toContain("commitEvolutionSandboxCommand({ type: 'detach-map' }");
        expect(deletion).toContain('signal.aborted');
        expect(deletion).not.toContain('saveWorldInfoSnapshot(');
        expect(deletion).not.toContain('persistMapEvolutionState(');
        expect(deletion).not.toContain("indexOf('::')");
        expect(deletion).toContain('expectedBookRevision: target.revision');
        expect(deletion).toContain('target?.chatId !== identity.chatId');
        expect(source).not.toContain('saveWorldInfoSnapshot');
        expect(source).not.toContain('persistManualDungeonMapDocument');
        expect(source).not.toContain('rememberCampaignBook');
        expect(source).not.toContain('persistLorebookScopeState');
        const api = readFileSync(new URL('../src/state/lorebook-api.js', import.meta.url), 'utf8');
        expect(api).not.toContain('commitLorebookScopeState');
        expect(api).not.toContain('/api/worldinfo/scope/save');
        for (const relative of ['../../../../../src/multihog/map-updater-executor.js', '../map-evolution.js']) {
            const agent = readFileSync(new URL(relative, import.meta.url), 'utf8');
            expect(agent).not.toContain('swipeSnapshots');
            expect(agent).not.toContain('stampTriggerMessage');
            expect(agent).not.toContain('snapshotCampaignLocationsBook');
        }
    });
});
