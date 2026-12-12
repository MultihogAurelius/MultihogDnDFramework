import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';

vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: vi.fn(), getChatViewSignal: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn() }));
import { getChatIdentity, getChatViewSignal } from '../../../chat-state-client.js';
import { readStateComponent } from '../src/state/sqlite-state-store.js';
import { readCampaignLoreContext, readCampaignLoreManifest, readCampaignLoreCatalog, readCampaignLoreEntry, readCampaignLoreEditEntry, readCampaignLoreSelection, readManifestPinTarget } from '../../../multihog/lore-catalog.js';

function fixture() {
    let context = { chatId: 'chat-a', scopeId: 'scope-a', signal: new AbortController().signal };
    const state = { activeRouterKeys: ['NPC:1'], activeWorldKeys: [], pinnedRouterKeys: ['LOC:2'] };
    const rows = [
        { id: 'NPC:1', revision: 2, book: 'Renamed human-readable book', entry: { uid: 0, comment: 'Sera', key: ['Sera'], content: 'Body' } },
        { id: 'LOC:2', revision: 2, book: 'Unrelated name', entry: { uid: 4, comment: 'Ward', key: [], content: 'Place' } },
    ];
    const request = vi.fn(async endpoint => ({ ok: true, json: async () => endpoint.endsWith('/catalog')
        ? { books: [...new Set(rows.map(row => row.book))], entries: rows.map(row => ({ id: row.id })), scopeState: { revision: 8, value: state } }
        : { entries: rows, targets: rows.map((row, index) => ({ id: row.id, revision: row.revision, bookId: index + 10, bookRevision: 7 })) } }));
    return { request, state, rows, options: { getContext: () => context, request, headers: () => ({}) },
        navigate(value) { context = value; } };
}

describe('read-only immutable campaign lore catalog', () => {
    beforeEach(() => vi.clearAllMocks());

    function singleEntryFixture() {
        const f = fixture();
        f.rows[0].category = 'NPC'; f.rows[1].category = 'LOC';
        f.request.mockImplementation(async (endpoint, init) => ({ ok: true, json: async () => endpoint.endsWith('/catalog')
            ? { entries: f.rows.map(row => ({ id: row.id, category: row.category, isSkeleton: Boolean(row.entry.extensions?.rpgSkeleton) })),
                scopeState: { value: f.state } }
            : { entries: f.rows.filter(row => JSON.parse(init.body).ids.includes(row.id)) } }));
        return f;
    }

    it('reads only the inspected scoped body and uses authoritative activation, irrespective of book name', async () => {
        const f = singleEntryFixture();
        const row = await readCampaignLoreEntry('NPC:1', 'NPC', f.options);
        expect(row).toMatchObject({ id: 'NPC:1', book: 'Renamed human-readable book', content: 'Body', is_active: true });
        expect(JSON.parse(f.request.mock.calls[1][1].body)).toEqual({ ids: ['NPC:1'] });
        f.state.activeRouterKeys = []; f.state.pinnedRouterKeys = ['NPC:1'];
        expect((await readCampaignLoreEntry('NPC:1', 'NPC', f.options)).is_active).toBe(true);
    });

    function editEntryFixture() {
        const f = singleEntryFixture(), original = f.request.getMockImplementation();
        f.request.mockImplementation(async (endpoint, init) => {
            const response = await original(endpoint, init), result = await response.json();
            if (endpoint.endsWith('/catalog')) result.scopeState.revision = 8;
            else result.targets = result.entries.map(row => ({ id: row.id, revision: row.revision, bookId: 10, bookRevision: 7 }));
            return { ok: true, json: async () => result };
        });
        return f;
    }

    it('single-entry editor inspection carries the exact immutable scoped revision target', async () => {
        const f = editEntryFixture();
        const entry = await readCampaignLoreEditEntry('LOC:2', 'LOC', f.options), target = readManifestPinTarget(entry);
        expect(JSON.parse(f.request.mock.calls[1][1].body)).toEqual({ ids: ['LOC:2'], scopeId: 'scope-a', includeEditTargets: true });
        expect(target).toMatchObject({ id: 'LOC:2', chatId: 'chat-a', scopeId: 'scope-a', revision: 8, entryRevision: 2, bookId: 10, bookRevision: 7 });
        expect(Object.isFrozen(target)).toBe(true);
    });

    it('inspects seed revisions only in the skeleton editor', async () => {
        const f = editEntryFixture();
        f.rows[1].entry.extensions = { rpgSkeleton: true };
        expect(await readCampaignLoreEditEntry('LOC:2', 'LOC', f.options)).toBeNull();
        expect(await readCampaignLoreEntry('LOC:2', 'LOC', { ...f.options, skeleton: true })).toBeNull();
        const entry = await readCampaignLoreEditEntry('LOC:2', 'LOC', { ...f.options, skeleton: true });
        expect(entry.content).toBe('Place');
        expect(readManifestPinTarget(entry)).toMatchObject({ id: 'LOC:2', scopeId: 'scope-a', entryRevision: 2, bookRevision: 7 });
    });

    it.each(['missing', 'duplicate', 'substituted', 'stale', 'scope'])('rejects %s single-entry edit targets', async failure => {
        const f = editEntryFixture(), original = f.request.getMockImplementation();
        f.request.mockImplementation(async (endpoint, init) => {
            const response = await original(endpoint, init), result = await response.json();
            if (failure === 'scope' && endpoint.endsWith('/catalog')) delete result.scopeState.revision;
            if (endpoint.endsWith('/read')) {
                if (failure === 'missing') delete result.targets;
                if (failure === 'duplicate') result.targets.push({ ...result.targets[0] });
                if (failure === 'substituted') result.targets[0].id = 'LOC:999';
                if (failure === 'stale') result.targets[0].revision++;
            }
            return { ok: true, json: async () => result };
        });
        await expect(readCampaignLoreEditEntry('LOC:2', 'LOC', f.options)).rejects.toThrow('inspected revisions');
    });

    it('never fetches foreign, wrong-category or seed bodies, or reads before bootstrap', async () => {
        for (const mode of ['foreign', 'category', 'seed', 'unloaded']) {
            const f = singleEntryFixture();
            if (mode === 'category') f.rows[0].category = 'LOC';
            if (mode === 'seed') f.rows[0].entry.extensions = { rpgSkeleton: true };
            if (mode === 'unloaded') f.navigate(null);
            expect(await readCampaignLoreEntry(mode === 'foreign' ? 'NPC:999' : 'NPC:1', 'NPC', f.options)).toBeNull();
            expect(f.request.mock.calls.some(([endpoint]) => endpoint.endsWith('/read'))).toBe(false);
        }
    });

    it('rejects missing, substituted or recategorized bodies and navigation during the single-entry read', async () => {
        for (const mode of ['missing', 'substituted', 'category', 'navigation']) {
            const f = singleEntryFixture(); const original = f.request.getMockImplementation();
            f.request.mockImplementation(async (endpoint, init) => {
                if (endpoint.endsWith('/read')) {
                    if (mode === 'navigation') f.navigate({ chatId: 'other', scopeId: 'other' });
                    if (mode === 'missing') return { ok: true, json: async () => ({ entries: [] }) };
                    if (mode === 'substituted') f.rows[0].id = 'NPC:999';
                    if (mode === 'category') f.rows[0].category = 'LOC';
                }
                return original(endpoint, init);
            });
            await expect(readCampaignLoreEntry('NPC:1', 'NPC', f.options)).rejects.toThrow();
        }
    });

    it('Scene View reads NPCs by scoped identity and never hides same-label NPCs or chooses their portrait by name', () => {
        const source = readFileSync(new URL('../immersion.js', import.meta.url), 'utf8');
        expect(source).toContain("return readCampaignLoreEntry(entryId, 'NPC')");
        expect(source).toContain('lookupCustomPortraitSrc(s, m.label, undefined, m.id)');
        expect(source).not.toContain('normalizeSceneCharacterLabel');
    });

    function selectionFixture() {
        const f = singleEntryFixture(); const original = f.request.getMockImplementation();
        f.request.mockImplementation(async (endpoint, init) => {
            const response = await original(endpoint, init);
            if (!endpoint.endsWith('/catalog')) return response;
            const result = await response.json();
            result.entries.forEach((entry, i) => { entry.label = f.rows[i].entry.comment; });
            return { ok: true, json: async () => result };
        });
        return f;
    }

    it('selective scene reads fetch exactly the inspected IDs and never widen selection', async () => {
        const f = selectionFixture();
        const result = await readCampaignLoreSelection(rows => rows.filter(row => row.category === 'LOC').map(row => row.id), f.options);
        expect(result.rows.map(row => row.id)).toEqual(['LOC:2']);
        expect(JSON.parse(f.request.mock.calls[1][1].body)).toEqual({ ids: ['LOC:2'] });
        const empty = selectionFixture();
        expect((await readCampaignLoreSelection(() => [], empty.options)).rows).toEqual([]);
        expect(empty.request).toHaveBeenCalledTimes(1);
        for (const ids of [['NPC:999'], ['LOC:2', 'LOC:2']]) {
            const invalid = selectionFixture();
            await expect(readCampaignLoreSelection(() => ids, invalid.options)).rejects.toThrow('unique scoped');
            expect(invalid.request).toHaveBeenCalledTimes(1);
        }
    });

    it('selective scene reads reject navigation, rename/category changes and missing bodies', async () => {
        for (const change of ['navigation', 'rename', 'category', 'missing']) {
            const f = selectionFixture(); const original = f.request.getMockImplementation();
            f.request.mockImplementation(async (endpoint, init) => {
                if (endpoint.endsWith('/read')) {
                    if (change === 'navigation') f.navigate({ chatId: 'other', scopeId: 'other' });
                    if (change === 'rename') f.rows[1].entry.comment = 'Renamed while reading';
                    if (change === 'category') f.rows[1].category = 'NPC';
                    if (change === 'missing') return { ok: true, json: async () => ({ entries: [] }) };
                }
                return original(endpoint, init);
            });
            await expect(readCampaignLoreSelection(() => ['LOC:2'], f.options)).rejects.toThrow();
        }
    });

    it('reads only acknowledged campaign ownership and never selects by name or prefix', () => {
        const signal = new AbortController().signal;
        getChatIdentity.mockReturnValue({ state: 'loaded', chatId: 'immutable-chat' });
        getChatViewSignal.mockReturnValue(signal);
        readStateComponent.mockReturnValue({ value: { lorebookScopeId: 'independent-scope' } });
        expect(readCampaignLoreContext()).toEqual({ chatId: 'immutable-chat', scopeId: 'independent-scope', signal });
        expect(readStateComponent).toHaveBeenCalledWith('campaign-config',
            { chatId: 'immutable-chat', fields: ['lorebookScopeId'] });
        readStateComponent.mockReturnValue({ value: {} });
        expect(readCampaignLoreContext().scopeId).toBe('immutable-chat');
        getChatIdentity.mockReturnValue({ state: 'failed', chatId: 'immutable-chat' });
        expect(readCampaignLoreContext()).toBeNull();
    });

    it('displays every scoped entry once, uses database pin/activation state, and never writes', async () => {
        const f = fixture();
        const before = structuredClone(f.state);
        const manifest = await readCampaignLoreManifest(f.options);
        expect(manifest.map(row => row.id)).toEqual(['NPC:1', 'LOC:2']);
        expect(manifest[0]).toMatchObject({ is_active: true, is_pinned: false, book: 'Renamed human-readable book' });
        expect(manifest[1]).toMatchObject({ is_active: true, is_pinned: true });
        expect(f.state).toEqual(before);
        expect(f.request.mock.calls.map(([endpoint]) => endpoint)).toEqual(['/api/worldinfo/catalog', '/api/worldinfo/entries/read']);
        expect(JSON.parse(f.request.mock.calls[0][1].body)).toEqual({ scopeId: 'scope-a', includeScopeState: true });
    });
    it('retains an immutable pin owner across UI spreads without exporting transient metadata', async () => {
        const f = fixture(), rows = await readCampaignLoreManifest(f.options), copy = { ...rows[0], content: 'Edited display draft' };
        const target = readManifestPinTarget(copy);
        expect(target).toMatchObject({ id: 'NPC:1', chatId: 'chat-a', scopeId: 'scope-a', revision: 8,
            entryRevision: 2, bookId: 10, bookRevision: 7 });
        expect(Object.isFrozen(target)).toBe(true);
        expect(JSON.stringify(copy)).not.toMatch(/scope-a|chat-a|manifest-scope-target|signal/);
        expect(readManifestPinTarget({ ...copy, id: 'NPC:999' })).toBeNull();
        expect(readManifestPinTarget(JSON.parse(JSON.stringify(copy)))).toBeNull();
    });
    it('rejects missing, duplicated or inconsistent edit revisions instead of inventing writable targets', async () => {
        for (const mode of ['missing', 'duplicate', 'entry-revision', 'book-id']) {
            const f = fixture(), original = f.request.getMockImplementation();
            f.request.mockImplementation(async (...args) => {
                const response = await original(...args);
                if (!args[0].endsWith('/read')) return response;
                const value = await response.json();
                if (mode === 'missing') delete value.targets;
                if (mode === 'duplicate') value.targets.push(value.targets[0]);
                if (mode === 'entry-revision') value.targets[0].revision++;
                if (mode === 'book-id') value.targets[0].bookId = 0;
                return { ok: true, json: async () => value };
            });
            await expect(readCampaignLoreManifest(f.options)).rejects.toThrow('inspected entry revisions');
        }
    });

    it('does not query unscoped books when no chat is loaded', async () => {
        const f = fixture(); f.navigate(null);
        expect(await readCampaignLoreManifest(f.options)).toEqual([]);
        expect(f.request).not.toHaveBeenCalled();
    });

    it('counts role metadata without reading bodies or writing scope state', async () => {
        const f = fixture();
        const catalog = await readCampaignLoreCatalog(f.options);
        expect(catalog.entries).toHaveLength(2);
        expect(f.request).toHaveBeenCalledTimes(1);
        expect(JSON.parse(f.request.mock.calls[0][1].body)).toEqual({ scopeId: 'scope-a' });
        f.navigate(null);
        expect(await readCampaignLoreCatalog(f.options)).toEqual({ entries: [], books: [] });
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    it('retains tagged-seed identity in mixed-book display rows', async () => {
        const f = fixture(); f.rows[1].entry.extensions = { rpgSkeleton: true };
        const rows = await readCampaignLoreManifest(f.options);
        expect(rows[0].isSkeleton).toBe(false);
        expect(rows[1].isSkeleton).toBe(true);
    });

    it('does not read bodies for an empty scope', async () => {
        const f = fixture(); f.rows.length = 0;
        expect(await readCampaignLoreManifest(f.options)).toEqual([]);
        expect(f.request).toHaveBeenCalledTimes(1);
    });

    it.each(['catalog', 'bodies'])('rejects navigation during %s instead of returning another campaign view', async stage => {
        const f = fixture(); const original = f.request.getMockImplementation();
        f.request.mockImplementation(async endpoint => {
            const response = await original(endpoint);
            if ((stage === 'catalog') === endpoint.endsWith('/catalog')) f.navigate({ chatId: 'chat-b', scopeId: 'scope-b' });
            return response;
        });
        await expect(readCampaignLoreManifest(f.options)).rejects.toMatchObject({ code: 'CAMPAIGN_CHANGED' });
    });

    it('rejects a revisited view even when its immutable IDs match', async () => {
        const f = fixture(); const controller = new AbortController();
        f.navigate({ chatId: 'chat-a', scopeId: 'scope-a', signal: controller.signal });
        const original = f.request.getMockImplementation();
        f.request.mockImplementation(async endpoint => { controller.abort(); return original(endpoint); });
        await expect(readCampaignLoreManifest(f.options)).rejects.toMatchObject({ code: 'CAMPAIGN_CHANGED' });
    });

    it('fails closed on duplicate IDs or bodies missing from the inspected catalog', async () => {
        const f = fixture(); f.rows[1].id = 'NPC:1';
        await expect(readCampaignLoreManifest(f.options)).rejects.toThrow('Duplicate');
        const g = fixture(); const original = g.request.getMockImplementation();
        g.request.mockImplementation(async endpoint => endpoint.endsWith('/read')
            ? { ok: true, json: async () => ({ entries: g.rows.slice(0, 1) }) } : original(endpoint));
        await expect(readCampaignLoreManifest(g.options)).rejects.toThrow('changed while reading');
    });

    it('removes the old activation/clone/prefix controls and startup reconciliation', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const settings = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        const panel = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
        for (const symbol of ['activateCampaignBooks', 'cloneCampaignStack', 'syncCampaignPrefixAndWorldsForChat', 'syncRouterPrefixDisplays']) {
            expect(source).not.toContain(symbol); expect(panel).not.toContain(symbol);
        }
        for (const id of ['rpg_tracker_activate_books_btn', 'rpg_tracker_clone_stack_btn', 'rpg_tracker_router_prefix_override', 'rpg_tracker_lore_debug_resync']) {
            expect(settings).not.toContain(id);
        }
        expect(panel).not.toContain('const manifest = prefix ?');
        expect(source).toContain('await branchCampaignChat()');
        expect(existsSync(new URL('../src/features/chat/clone-campaign-stack.js', import.meta.url))).toBe(false);
    });
});
