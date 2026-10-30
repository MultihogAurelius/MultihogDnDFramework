import { afterEach, expect, it, vi } from 'vitest';
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, commitLoreDefinitionValue } from '../src/state/sqlite-state-store.js';
afterEach(() => vi.unstubAllGlobals());
it('verifies the owning acknowledgement before adopting its sparse configuration and revision', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = []; let malformed = false;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 3, value: {} }, campaign: {}, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        expect(url).toBe('/api/multihog/lore/definitions/commit'); requests.push(body);
        return new Response(JSON.stringify({ scopeId: 'current', component: 'global-config', revision: body.expectedRevision + 1,
            mutationId: malformed ? 'foreign' : body.mutationId, operation: body.operation, affectedIds: ['stock:npc'], value: { routerModules: { npc: { enabled: false } } } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: '' });
    const operation = { type: 'stock-set', id: 'npc', field: 'enabled', value: false };
    await commitLoreDefinitionValue(operation, { expectedRevision: 3, mutationId: 'owned' });
    expect(readStateComponent('global-config', { fields: ['routerModules'] })).toMatchObject({ revision: 4, value: { routerModules: { npc: { enabled: false } } } });
    expect(requests).toEqual([{ operation, expectedRevision: 3, mutationId: 'owned' }]);
    malformed = true;
    await expect(commitLoreDefinitionValue(operation, { expectedRevision: 4, mutationId: 'bad' })).rejects.toMatchObject({ code: 'STATE_REFRESH_REQUIRED' });
    expect(readStateComponent('global-config', { fields: [] }).revision).toBe(4);
});
