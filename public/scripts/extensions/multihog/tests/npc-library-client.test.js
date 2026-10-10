import fs from 'node:fs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ view: {}, commit: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => services.view, commitNpcLibraryOperations: services.commit }));
vi.mock('../src/ui/panel/card-synopsis.js', () => ({ getCardAppearanceSynopsis: () => '' }));
import { readNpcLibrary, saveNpcToLibrary, deleteNpcFromLibrary, importNpcPackages } from '../npc-library.js';

describe('first-party NPC library record requests', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.view = Object.freeze({ revision: 3, value: Object.freeze({ npcLibrary: Object.freeze([
            Object.freeze({ id: 'existing-id', name: 'Sera', content: 'Captain', keys: ['Sera'], portraitPath: 'retained' }),
        ]) }) });
        services.commit.mockResolvedValue({ records: [{ id: 'acknowledged-id', name: 'Sera' }] });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('returns detached presentation records rather than mutable authority', () => {
        const records = readNpcLibrary();
        records[0].content = 'Presentation edit';
        records.push({ id: 'local' });
        expect(services.view.value.npcLibrary).toHaveLength(1);
        expect(services.view.value.npcLibrary[0].content).toBe('Captain');
    });
    it('binds an inspected existing name to its record ID and omits unrelated settings', async () => {
        expect(await saveNpcToLibrary({ name: 'Sera', content: 'Updated', keys: ['Captain'] })).toMatchObject({ id: 'acknowledged-id' });
        expect(services.commit).toHaveBeenCalledWith([{ op: 'update', id: 'existing-id', name: 'Sera', content: 'Updated', keys: ['Captain'] }],
            { expectedRevision: 3 });
        expect(services.view.value.npcLibrary[0].content).toBe('Captain');
    });
    it('sends inline bytes with the create operation, without a separate upload', async () => {
        vi.stubGlobal('fetch', vi.fn());
        await saveNpcToLibrary({ name: 'Other', content: 'Mage', keys: [], portraitSrc: 'data:image/png;base64,AQID' });
        expect(services.commit.mock.calls[0][0][0]).toMatchObject({ op: 'create', portraitSrc: 'data:image/png;base64,AQID' });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('does not conceal portrait-read failures or claim a successful record save', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));
        await expect(saveNpcToLibrary({ name: 'Other', content: 'Mage', portraitSrc: '/missing.png' })).rejects.toThrow('404');
        expect(services.commit).not.toHaveBeenCalled();
    });
    it('imports a whole package batch as one owning request with server-assigned IDs and names', async () => {
        await importNpcPackages(JSON.stringify([{ name: 'Sera', content: 'Captain', id: 'embedded-old-id' }, { name: 'Sera', content: 'Mage' }]));
        expect(services.commit).toHaveBeenCalledTimes(1);
        expect(services.commit.mock.calls[0][0]).toHaveLength(2);
        for (const operation of services.commit.mock.calls[0][0]) {
            expect(operation).toMatchObject({ op: 'create', uniqueName: true, name: 'Sera' });
            expect(operation).not.toHaveProperty('id');
        }
    });
    it('an invalid package and a failed delete leave the acknowledged catalog untouched', async () => {
        await expect(importNpcPackages(JSON.stringify([{ name: 'Other', content: 'Valid' }, { name: 'Invalid' }]))).rejects.toThrow();
        expect(services.commit).not.toHaveBeenCalled();
        services.commit.mockRejectedValueOnce(new Error('Conflict'));
        await expect(deleteNpcFromLibrary('existing-id')).rejects.toThrow('Conflict');
        expect(services.view.value.npcLibrary).toHaveLength(1);
    });
    it('deleting an absent inspected ID is a no-op; deleting an existing ID never deletes files', async () => {
        vi.stubGlobal('fetch', vi.fn());
        expect(await deleteNpcFromLibrary('absent')).toBe(false);
        expect(await deleteNpcFromLibrary('existing-id')).toBe(true);
        expect(services.commit).toHaveBeenCalledWith([{ op: 'delete', id: 'existing-id' }], { expectedRevision: 3 });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('has no settings mutation, swallowed portrait upload or native file deletion path', () => {
        const source = fs.readFileSync(new URL('../npc-library.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/getSettings|saveGlobalFields|upsertLibraryNpc|removeLibraryNpcRecord|deletePortraitFile|persistLibraryPortrait/);
        const storage = fs.readFileSync(new URL('../portrait-storage.js', import.meta.url), 'utf8');
        expect(storage).not.toMatch(/uploadPortraitDataUrl|persistPortraitSrc|countPortraitPathRefs|\/api\/images\/(?:upload|delete)/);
    });
});
