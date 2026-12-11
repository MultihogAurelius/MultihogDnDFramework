import { afterEach, expect, it, vi } from 'vitest';
const session = vi.hoisted(() => ({ chatId: 'chat-a', state: 'loaded', fence: new AbortController() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: session.state, chatId: session.chatId }), getChatViewSignal: () => session.fence.signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent, flushStateSaves } from '../src/state/sqlite-state-store.js';
import { bindNativeAgentConfiguration, commitNativeConfigurationValues } from '../../../multihog/native-agent-configuration.js';
import { createRelationshipPreferenceControl } from '../../../multihog/relationship-preference-control.js';

afterEach(() => vi.unstubAllGlobals());
it.each(['loaded', 'unloaded'])('relationship dialog joins the real native global owner and retries one envelope with a %s chat', async state => {
    session.state = state; session.chatId = state === 'loaded' ? 'chat-a' : null; session.fence = new AbortController();
    const root = { querySelector: () => null, body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }) };
    vi.stubGlobal('window', { addEventListener: vi.fn() }); vi.stubGlobal('document', root);
    const requests = [], saved = vi.fn(), report = vi.fn(); let accepted;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 1, value: {} },
            campaign: state === 'loaded' ? { tracker: { revision: 0, value: { npcRelationshipMax: 300 } } } : {},
            history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/global/commit') throw new Error(`Unexpected ${url}`);
        requests.push(body);
        if (!accepted) { accepted = structuredClone(body); throw new TypeError('Lost relationship acknowledgement'); }
        expect(body).toEqual(accepted);
        return new Response(JSON.stringify({ revision: 2, value: { npcRelationshipUpdateMode: 'regex', npcRelationshipStateTrackerPrompt: 'Literal {{max}}' } }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: session.chatId });
    bindNativeAgentConfiguration(root, { afterSaved: saved, report });
    const editor = await createRelationshipPreferenceControl({ write: (component, values, options) => commitNativeConfigurationValues(component, values, { ...options, root }) });
    expect(editor.builtInPrompt).toContain(state === 'loaded' ? '-300 through +300' : '-150 through +150');
    const values = { npcRelationshipUpdateMode: 'regex', npcRelationshipStateTrackerPrompt: 'Literal {{max}}' };
    await expect(editor.save(values)).rejects.toThrow('Lost relationship acknowledgement'); expect(saved).not.toHaveBeenCalled();
    expect(readStateComponent('global-config', { fields: ['npcRelationshipUpdateMode'] }).value.npcRelationshipUpdateMode).toBe('state_tracker');
    await editor.save(values); await flushStateSaves();
    expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect(requests[0].expectedRevision).toBe(1);
    expect(requests[0].operations.filter(operation => !['factoryVersion', 'customizedPaths'].includes(operation.path))).toEqual([
        { type: 'set', path: 'npcRelationshipUpdateMode', value: 'regex' },
        { type: 'set', path: 'npcRelationshipStateTrackerPrompt', value: 'Literal {{max}}' },
    ]); expect(requests[0]).not.toHaveProperty('chatId');
    expect(saved).toHaveBeenCalledExactlyOnceWith({ component: 'global-config', keys: Object.keys(values) });
    expect(readStateComponent('global-config', { fields: Object.keys(values) }).value).toEqual(values);
});
