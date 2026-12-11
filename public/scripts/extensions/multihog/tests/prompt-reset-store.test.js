import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }), getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves } from '../src/state/sqlite-state-store.js';
import { createPromptResetController } from '../../../multihog/prompt-release-controller.js';
import { createAgentConfigurationEditor } from '../../../multihog/native-agent-configuration.js';
afterEach(() => vi.unstubAllGlobals());
it('retries an acknowledged manual reset through the real store without acknowledging the pending release', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = [], trace = []; let receipt, revision = 2, campaignValue = { systemPromptTemplate: 'CUSTOM CORE', userPromptSuffix: 'CUSTOM SUFFIX' };
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 1, value: { lastSeenPromptDefaultsFingerprint: 'old-release' } }, campaign: {
            'campaign-config': { revision, value: campaignValue }, scheduler: { revision: 0, value: {} }, tracker: { revision: 0, value: {} },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url === '/api/multihog/campaign/commit') {
            trace.push('typed'); expect(body.expectedRevision).toBe(revision);
            for (const op of body.operations) if (op.type === 'set') campaignValue[op.path] = op.value; else delete campaignValue[op.path];
            revision++; return new Response(JSON.stringify({ revision, value: campaignValue }));
        }
        if (url === '/api/multihog/prompts/release/inspect') return new Response(JSON.stringify({ chatId: 'chat-a', chatRevision: 4,
            expectedRevisions: { 'global-config': 1, 'campaign-config': revision, scheduler: 0, tracker: 0 }, release: { version: 'new', fingerprint: 'new' }, changedCategories: ['tracker'] }));
        if (url !== '/api/multihog/prompts/reset') throw new Error(`Unexpected request ${url}`);
        requests.push(body); trace.push('reset');
        if (!receipt) { revision++; campaignValue = {}; receipt = { ...body, ok: true, release: { version: 'new', fingerprint: 'new' },
            revisions: { 'global-config': 1, 'campaign-config': revision, scheduler: 0, tracker: 0 } }; throw new TypeError('Lost reset acknowledgement'); }
        return new Response(JSON.stringify(receipt));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' }); const controller = createPromptResetController({ mutationId: () => 'reset-retry' });
    createAgentConfigurationEditor('campaign-config').stage({ systemPromptTemplate: 'JUST TYPED CORE' }, 600);
    await expect(controller.reset('core')).rejects.toThrow('Lost reset'); expect(appStateClient.writable).toBe(false);
    expect(readStateComponent('campaign-config', { fields: ['systemPromptTemplate'] }).value.systemPromptTemplate).toBe('JUST TYPED CORE');
    await controller.reset('core'); await flushStateSaves(); expect(requests[0]).toEqual(requests[1]);
    expect(requests[0]).not.toHaveProperty('categories'); expect(requests[0]).not.toHaveProperty('autoUpdate');
    expect(readStateComponent('global-config', { fields: ['lastSeenPromptDefaultsFingerprint'] }).value.lastSeenPromptDefaultsFingerprint).toBe('old-release');
    expect(readStateComponent('campaign-config', { fields: ['systemPromptTemplate'] }).value.systemPromptTemplate).not.toBe('CUSTOM CORE');
    expect(appStateClient.writable).toBe(true);
    expect(trace).toEqual(['typed', 'reset', 'reset']);
});
