import { afterEach, expect, it, vi } from 'vitest';
const session = vi.hoisted(() => ({ chatId: 'chat-a', fence: new AbortController() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: session.chatId }), getChatViewSignal: () => session.fence.signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, flushStateSaves, readStateComponent } from '../src/state/sqlite-state-store.js';
import { bindNativeAgentConfiguration, commitNativePortraitPromptIntent, commitNativeImagePreferenceIntent } from '../../../multihog/native-agent-configuration.js';
import { getDefaultPortraitLocationSystemPrompt } from '../src/state/portrait-prompts.js';

afterEach(() => vi.unstubAllGlobals());
class Control extends EventTarget { value = ''; checked = false; disabled = false; style = {}; }
it('portrait typing, save, NPC policy and reset share the real global queue without serializing unrelated settings', async () => {
    const nodes = new Map(['rpg_portrait_npc_system_prompt', 'rpg_portrait_location_system_prompt', 'rpg_portrait_prompt_word_target',
        'rpg_portrait_location_include_present_npcs', 'rpg_portrait_location_btn_reset_prompt'].map(id => ['#' + id, new Control()]));
    const document = { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }),
        querySelector: selector => nodes.get(selector) || null, querySelectorAll: () => [] };
    vi.stubGlobal('window', { addEventListener: vi.fn() }); vi.stubGlobal('document', document);
    let revision = 1;
    const values = { locationImages: true, portraitNpcSystemPrompt: 'Old NPC', portraitCharacterSystemPrompt: 'Party', portraitPromptWordTarget: 200,
        portraitLocationSystemPrompt: getDefaultPortraitLocationSystemPrompt(false), savedPortraitPromptPresets: {},
        savedCartridges: [{ name: 'Unrelated large payload', values: { custom: 'x'.repeat(10000) } }] };
    const requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        const body = JSON.parse(init.body);
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision, value: values }, campaign: {
            'campaign-config': { revision: 0, value: {} }, tracker: { revision: 0, value: {} }, map: { revision: 0, value: {} },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url !== '/api/multihog/global/commit') throw new Error(`Unexpected request ${url}`);
        expect(body.expectedRevision).toBe(revision); requests.push(structuredClone(body));
        for (const operation of body.operations) if (operation.type === 'set') values[operation.path] = operation.value; else delete values[operation.path];
        return new Response(JSON.stringify({ revision: ++revision, value: values }));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: 'chat-a' });
    bindNativeAgentConfiguration(document, { confirmReset: () => true, notify: vi.fn() });
    const npc = nodes.get('#rpg_portrait_npc_system_prompt'), word = nodes.get('#rpg_portrait_prompt_word_target');
    npc.value = 'New NPC'; npc.dispatchEvent(new Event('input')); word.value = '350'; word.dispatchEvent(new Event('input'));
    const saved = commitNativePortraitPromptIntent({ type: 'save', name: 'Mine' }, { chatId: session.chatId, signal: session.fence.signal, root: document });
    await flushStateSaves(); await saved;
    expect(requests).toHaveLength(2);
    const payloadPaths = request => request.operations.map(operation => operation.path).filter(path => !['factoryVersion', 'customizedPaths'].includes(path));
    expect(payloadPaths(requests[0])).toEqual(['portraitNpcSystemPrompt', 'portraitPromptWordTarget']);
    expect(payloadPaths(requests[1])).toEqual(['savedPortraitPromptPresets', 'activePortraitPromptPresetId']);
    expect(readStateComponent('global-config', { fields: ['savedPortraitPromptPresets'] }).value.savedPortraitPromptPresets.Mine)
        .toMatchObject({ npcSystemPrompt: 'New NPC', wordTarget: 350 });
    const location = nodes.get('#rpg_portrait_location_system_prompt'), toggle = nodes.get('#rpg_portrait_location_include_present_npcs');
    location.value = 'My custom location'; location.dispatchEvent(new Event('input'));
    toggle.checked = true; toggle.dispatchEvent(new Event('change')); await flushStateSaves();
    expect(requests).toHaveLength(4);
    expect(payloadPaths(requests[3])).toEqual(['portraitLocationIncludePresentNpcs']);
    expect(requests[3].operations[0]).toEqual({ type: 'set', path: 'portraitLocationIncludePresentNpcs', value: true });
    expect(location.value).toBe('My custom location');
    const reset = nodes.get('#rpg_portrait_location_btn_reset_prompt'); reset.dispatchEvent(new Event('click'));
    await vi.waitFor(() => expect(requests).toHaveLength(5)); await flushStateSaves();
    expect(location.value).toBe(getDefaultPortraitLocationSystemPrompt(true));
    const context = { chatId: session.chatId, signal: session.fence.signal, root: document };
    await commitNativeImagePreferenceIntent({ key: 'portraitAutoGenerateSceneView', value: true }, context);
    expect(requests).toHaveLength(6);
    expect(readStateComponent('global-config', { fields: ['portraitAutoGenerateSceneView', 'portraitRegenerateVisitedLocations', 'portraitAutoGenerateLocations', 'portraitLocationIncludePresentNpcs'] }).value)
        .toEqual({ portraitAutoGenerateSceneView: true, portraitRegenerateVisitedLocations: true, portraitAutoGenerateLocations: false, portraitLocationIncludePresentNpcs: true });
    await commitNativeImagePreferenceIntent({ key: 'locationImages', value: false }, context);
    expect(requests).toHaveLength(7);
    expect(readStateComponent('global-config', { fields: ['locationImages', 'portraitAutoGenerateSceneView', 'portraitRegenerateVisitedLocations', 'portraitLocationIncludePresentNpcs'] }).value)
        .toEqual({ locationImages: false, portraitAutoGenerateSceneView: false, portraitRegenerateVisitedLocations: false, portraitLocationIncludePresentNpcs: false });
    for (const request of requests) {
        expect(request).not.toHaveProperty('chatId'); expect(payloadPaths(request)).not.toContain('savedCartridges');
        expect(JSON.stringify(request)).not.toContain('x'.repeat(10000));
    }
    npc.value = 'Detached edit'; npc.dispatchEvent(new Event('input')); session.chatId = 'chat-b'; session.fence.abort();
    await flushStateSaves(); expect(requests).toHaveLength(7);
});
