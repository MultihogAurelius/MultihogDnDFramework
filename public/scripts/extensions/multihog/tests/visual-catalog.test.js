import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../multihog/lore-catalog.js', () => ({ readCampaignLoreCatalog: vi.fn(), readCampaignLoreContext: vi.fn() }));
import { captureVisualScan, readScopedVisualCatalog } from '../../../multihog/visual-catalog.js';

describe('scoped visual catalog scans', () => {
    const context = () => ({ chatId: 'chat', scopeId: 'scope', signal: { aborted: false } });
    it('uses scoped compact IDs and metadata categories irrespective of book names, preserving duplicate labels', async () => {
        const view = context();
        const readCatalog = vi.fn().mockResolvedValue({ entries: [
            { id: 'NPC:1', category: 'NPC', label: 'Sera', book: 'Renamed People', content: 'Must not be used' },
            { id: 'NPC:2', category: 'NPC', label: 'Sera', book: 'Anything' },
            { id: 'LOC:3', category: 'LOC', label: 'City :: Ward', book: 'Not Locations' },
            { id: 'LOC:4', category: 'LOC', label: 'Seed', isSkeleton: true },
        ] });
        const options = { getContext: () => view, readCatalog };
        expect(await readScopedVisualCatalog('NPC', options)).toEqual([
            { id: 'NPC:1', label: 'Sera', selector: { kind: 'npc', entryId: 'NPC:1' } },
            { id: 'NPC:2', label: 'Sera', selector: { kind: 'npc', entryId: 'NPC:2' } },
        ]);
        expect(await readScopedVisualCatalog('LOC', options)).toEqual([
            { id: 'LOC:3', label: 'City :: Ward', selector: { kind: 'location', entryId: 'LOC:3' } },
        ]);
    });
    it('checks navigation and scope changes after asynchronous reads', async () => {
        for (const change of [view => { view.chatId = 'other'; }, view => { view.scopeId = 'other'; }, view => { view.signal.aborted = true; }]) {
            const view = context();
            await expect(readScopedVisualCatalog('NPC', { getContext: () => view,
                readCatalog: async () => { change(view); return { entries: [] }; } })).rejects.toMatchObject({ code: 'CAMPAIGN_CHANGED' });
        }
    });
    it('a scan fence retains its original context across several reads', () => {
        const view = context();
        const assertCurrent = captureVisualScan({ getContext: () => view });
        assertCurrent();
        view.scopeId = 'different';
        expect(assertCurrent).toThrow('campaign changed');
    });
    it('does not fetch before a chat has loaded and does not accept malformed or duplicate IDs', async () => {
        const readCatalog = vi.fn();
        expect(await readScopedVisualCatalog('NPC', { getContext: () => null, readCatalog })).toEqual([]);
        expect(readCatalog).not.toHaveBeenCalled();
        for (const entries of [[{ category: 'NPC', id: 'Book::0', label: 'Sera' }],
            [{ category: 'NPC', id: 'NPC:1', label: 'Sera' }, { category: 'NPC', id: 'NPC:1', label: 'Other' }]]) {
            await expect(readScopedVisualCatalog('NPC', { getContext: context, readCatalog: async () => ({ entries }) })).rejects.toThrow('identity');
        }
    });
    it('automatic image code cannot infer campaign books or send catalog bodies to generation', () => {
        const source = readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/getEffectiveRouterCampaignPrefix|updateWorldInfoList|loadWorldInfo\(|loadLocationLorebookMap/);
        expect(source).toContain("readScopedVisualCatalog('NPC')");
        expect(source).toContain("readScopedVisualCatalog('LOC')");
        expect(source).toContain('resolveImageSubjectContext(selector)');
        expect(source).not.toContain("resolveImageSubjectContext({ kind: 'character', label: name })");
        expect(source).toContain('knownEntities.add(entry.id)');
        expect(source).not.toContain('entry.content');
    });
});
