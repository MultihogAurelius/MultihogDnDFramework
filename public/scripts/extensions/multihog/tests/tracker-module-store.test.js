import { afterEach, expect, it, vi } from 'vitest';
const session = vi.hoisted(() => ({ chatId: 'original', revision: 12, fence: new AbortController() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: session.chatId, revision: session.revision }), getChatViewSignal: () => session.fence.signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent } from '../src/state/sqlite-state-store.js';
import { createTrackerModulePanel } from '../../../multihog/tracker-module-panel.js';
import { trackerModulePanelSettings } from '../../../multihog/tracker-module-panel-contract.js';
afterEach(() => vi.unstubAllGlobals());
it('real store retries the original module intent after lost acknowledgement and adopts only its owning component', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }), querySelector: () => null, querySelectorAll: () => [] });
    const revisions = { 'global-config': 1, 'campaign-config': 2, scheduler: 3 };
    const values = { 'global-config': {}, 'campaign-config': {}, scheduler: { use24hTime: true } };
    const requests = [], receipts = new Map(); let lose = true;
    const inspect = () => ({ chatId: session.chatId, chatRevision: 12, revisions: { ...revisions },
        settings: trackerModulePanelSettings(values['global-config'], values['campaign-config'], values.scheduler) });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: revisions['global-config'], value: values['global-config'] },
            campaign: Object.fromEntries(['campaign-config', 'scheduler', 'tracker', 'map'].map(key => [key, { revision: revisions[key] || 0, value: values[key] || {} }])), history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url === '/api/multihog/tracker/modules/inspect') return new Response(JSON.stringify(inspect()));
        if (url !== '/api/multihog/tracker/modules/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(structuredClone(body));
        if (!receipts.has(body.mutationId)) {
            expect(body).toMatchObject({ expectedChatRevision: 12, expectedGlobalRevision: 1, expectedCampaignRevision: 2, expectedSchedulerRevision: 3 });
            values['campaign-config'].modules = { party: false, 'benched party': false }; values['campaign-config'].syspromptModules = { party_bench: false }; revisions['campaign-config']++;
            receipts.set(body.mutationId, { ok: true, operation: body.operation, ...inspect() });
        }
        if (lose) { lose = false; throw new Error('lost module intent acknowledgement'); }
        return new Response(JSON.stringify(receipts.get(body.mutationId)));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded(); await initializeSqliteStateStore({ chatId: session.chatId });
    const panel = await createTrackerModulePanel(), operation = { type: 'enabled', tag: 'PARTY', enabled: false };
    await expect(panel.submit(operation)).rejects.toThrow('lost module intent');
    await expect(panel.submit({ type: 'reset', tag: 'TIME' })).rejects.toThrow('original pending');
    expect(await panel.submit(operation)).toMatchObject({ ok: true, detached: false }); expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect(readStateComponent('campaign-config', { fields: ['modules'] })).toMatchObject({ revision: 3, value: { modules: { party: false, 'benched party': false } } });
    expect(readStateComponent('global-config', { fields: [] }).revision).toBe(1); expect(readStateComponent('scheduler', { fields: [] }).revision).toBe(3);
});
