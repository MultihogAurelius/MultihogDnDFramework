import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }), getChatViewSignal: () => new AbortController().signal }));
import { appStateClient } from '../../../app-state-client.js';
import { commitPromptRelease, initializeSqliteStateStore, readStateComponent, flushStateSaves, getStateStoreStatus } from '../src/state/sqlite-state-store.js';
import { createPromptReleaseController } from '../../../multihog/prompt-release-controller.js';
afterEach(() => vi.unstubAllGlobals());
it('retries atomic prompt acknowledgement through real global/campaign queues and adopts both authorities', async () => {
    vi.stubGlobal('window', { addEventListener: vi.fn() });
    vi.stubGlobal('document', { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) });
    const requests = []; let receipt, globalRevision = 1, campaignRevision = 2;
    let globalValue = { worldProgressionSystemPrompt: 'CUSTOM WORLD' }, campaignValue = { systemPromptTemplate: 'CUSTOM TRACKER' };
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: globalRevision, value: globalValue }, campaign: {
            'campaign-config': { revision: campaignRevision, value: campaignValue }, scheduler: { revision: 0, value: {} },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url === '/api/multihog/prompts/release/inspect') return new Response(JSON.stringify({ chatId: 'chat-a', chatRevision: 4,
            expectedRevisions: { 'global-config': 1, 'campaign-config': 2, scheduler: 0, tracker: 0 }, release: { version: 'new', fingerprint: 'new' },
            acknowledgedFingerprint: 'old', changedCategories: ['tracker', 'world'] }));
        if (url !== '/api/multihog/prompts/release/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(body);
        if (body.chatId === '') {
            globalRevision++;
            globalValue = { lastSeenPromptDefaultsFingerprint: body.fingerprint };
            return Response.json({ ...body, ok: true, release: { version: 'next', fingerprint: body.fingerprint }, revisions: { 'global-config': globalRevision } });
        }
        if (!receipt) {
            globalRevision++; campaignRevision++; globalValue = { lastSeenPromptDefaultsFingerprint: 'new' }; campaignValue = {};
            receipt = { ...body, ok: true, release: { version: 'new', fingerprint: 'new' }, revisions: { 'global-config': 2, 'campaign-config': 3, scheduler: 0, tracker: 0 } };
            throw new TypeError('Lost prompt release acknowledgement');
        }
        return new Response(JSON.stringify(receipt));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    let nonce = 0;
    const saved = vi.fn(), controller = createPromptReleaseController({ mutationId: () => `release-${++nonce}`, choose: async () => ({ categories: ['tracker', 'world'] }), onSaved: saved });
    await expect(controller.review()).rejects.toThrow('Lost prompt release'); expect(saved).not.toHaveBeenCalled();
    expect(appStateClient.writable).toBe(false);
    expect(readStateComponent('campaign-config', { fields: ['systemPromptTemplate'] }).value.systemPromptTemplate).toBe('CUSTOM TRACKER');
    await controller.review(); await flushStateSaves();
    expect(requests[0]).toEqual(requests[1]); expect(saved).toHaveBeenCalledOnce();
    expect(readStateComponent('global-config', { fields: ['lastSeenPromptDefaultsFingerprint'] }).value.lastSeenPromptDefaultsFingerprint).toBe('new');
    expect(readStateComponent('campaign-config', { fields: ['systemPromptTemplate'] }).value.systemPromptTemplate).not.toBe('CUSTOM TRACKER');
    expect(appStateClient.writable).toBe(true); expect(getStateStoreStatus()).toMatchObject({ dirty: false, pending: false, unsafe: false });
    const activeCampaign = readStateComponent('campaign-config', { fields: ['systemPromptTemplate'] });
    expect(await commitPromptRelease({ chatId: '', expectedChatRevision: null, expectedRevisions: { 'global-config': 2 },
        fingerprint: 'next', mutationId: 'account-release', categories: [] })).toMatchObject({ ok: true, chatId: '' });
    expect(readStateComponent('global-config', { fields: ['lastSeenPromptDefaultsFingerprint'] })).toMatchObject({
        revision: 3, value: { lastSeenPromptDefaultsFingerprint: 'next' },
    });
    expect(readStateComponent('campaign-config', { fields: ['systemPromptTemplate'] })).toEqual(activeCampaign);
    await expect(controller.review()).rejects.toThrow('acknowledgement is invalid');
    expect(appStateClient.writable).toBe(false); expect(saved).toHaveBeenCalledOnce();
});
