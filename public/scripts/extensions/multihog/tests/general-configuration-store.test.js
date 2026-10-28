import { afterEach, expect, it, vi } from 'vitest';
const session = vi.hoisted(() => ({ chatId: 'chat-a', fence: new AbortController() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: session.chatId }), getChatViewSignal: () => session.fence.signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, flushStateSaves, readStateComponent } from '../src/state/sqlite-state-store.js';
import { bindNativeAgentConfiguration } from '../../../multihog/native-agent-configuration.js';
import { bindNarrativePacing } from '../../../multihog/narrative-pacing-control.js';
import { bindOnboardingRng } from '../../../multihog/rng-mode-control.js';

afterEach(() => vi.unstubAllGlobals());
class Control extends EventTarget { value = ''; checked = false; disabled = false; style = {}; }
it('native and onboarding pacing share the real campaign owner with Core typing, while general fields stay global', async () => {
    const nodes = new Map([['#rpg_tracker_core_prompt', new Control()], ['#rpg_tracker_debug', new Control()], ['#rpg_tracker_font_size', new Control()]]);
    const radios = ['normal', 'shorter_outputs', 'high_agency', 'downtime'].map(value => { const node = new Control(); node.value = value; return node; });
    const rngRadios = ['hybrid', 'legacy', 'none'].map(value => { const node = new Control(); node.value = value; return node; });
    nodes.set('#rpg_tracker_dice_d100_mode', new Control());
    for (const mode of ['normal', 'shorter_outputs', 'high_agency', 'downtime']) nodes.set(`input[name="rpg_narrative_pacing"][value="${mode}"]`, new Control());
    const document = { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }),
        querySelector: selector => nodes.get(selector) || null,
        querySelectorAll: selector => selector === 'input[name="rt_onboarding_narrative_pacing"]' ? radios
            : selector === 'input[name="rt_onboarding_rng_mode"]' ? rngRadios : [] };
    vi.stubGlobal('window', { addEventListener: vi.fn() }); vi.stubGlobal('document', document);
    const revisions = { 'global-config': 1, 'campaign-config': 2 }, values = {
        'global-config': {}, 'campaign-config': { systemPromptTemplate: 'Old Core', narrativePacing: 'normal' },
    }, requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: 1, value: values['global-config'] }, campaign: {
            'campaign-config': { revision: 2, value: values['campaign-config'] }, tracker: { revision: 0, value: {} }, map: { revision: 0, value: {} },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        const component = url === '/api/multihog/campaign/commit' ? body.component : url === '/api/multihog/global/commit' ? 'global-config' : null;
        if (!component) throw new Error(`Unexpected request ${url}`);
        expect(body.expectedRevision).toBe(revisions[component]); requests.push({ url, body });
        for (const operation of body.operations) if (operation.type === 'set') values[component][operation.path] = operation.value; else delete values[component][operation.path];
        revisions[component]++; return new Response(JSON.stringify({ revision: revisions[component], value: values[component] }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    const afterSaved = vi.fn(); bindNativeAgentConfiguration(document, { afterSaved });
    bindNarrativePacing({ isConnected: true, querySelectorAll: () => radios });
    const core = nodes.get('#rpg_tracker_core_prompt'); core.value = 'New Core'; core.dispatchEvent(new Event('input'));
    radios[2].checked = true; radios[2].dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(radios[2].disabled).toBe(false)); await flushStateSaves();
    expect(requests).toHaveLength(1); expect(requests[0].body.chatId).toBe('chat-a');
    expect(requests[0].body.operations).toEqual(expect.arrayContaining([
        { type: 'set', path: 'systemPromptTemplate', value: 'New Core' }, { type: 'set', path: 'narrativePacing', value: 'high_agency' },
    ])); expect(requests[0].body.operations).toHaveLength(2);
    expect(nodes.get('input[name="rpg_narrative_pacing"][value="high_agency"]').checked).toBe(true);
    const font = nodes.get('#rpg_tracker_font_size'); font.value = '21'; font.dispatchEvent(new Event('input'));
    const debug = nodes.get('#rpg_tracker_debug'); debug.checked = true; debug.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(requests).toHaveLength(2)); await flushStateSaves();
    expect(requests[1].url).toBe('/api/multihog/global/commit'); expect(requests[1].body).not.toHaveProperty('chatId');
    expect(readStateComponent('global-config', { fields: ['fontSize', 'debugMode'] }).value).toEqual({ fontSize: 21, debugMode: true });
    expect(afterSaved).toHaveBeenCalledWith({ component: 'global-config', keys: ['fontSize', 'debugMode'] });
    bindOnboardingRng({ isConnected: true, querySelectorAll: () => rngRadios });
    rngRadios[0].checked = true; rngRadios[0].dispatchEvent(new Event('change'));
    const d100 = nodes.get('#rpg_tracker_dice_d100_mode'); d100.checked = true; d100.dispatchEvent(new Event('change'));
    await flushStateSaves(); expect(requests).toHaveLength(4);
    expect(readStateComponent('campaign-config', { fields: ['rngEnabled', 'diceFunctionTool', 'diceD100Mode', 'rngToolD100', 'rngQueueD100'] }).value)
        .toEqual({ rngEnabled: true, diceFunctionTool: true, diceD100Mode: true, rngToolD100: true, rngQueueD100: true });
    for (const request of requests.slice(2)) expect(request.body.chatId).toBe('chat-a');
    session.chatId = 'chat-b'; session.fence.abort(); radios[3].checked = true; radios[3].dispatchEvent(new Event('change'));
    expect(requests).toHaveLength(4);
});
