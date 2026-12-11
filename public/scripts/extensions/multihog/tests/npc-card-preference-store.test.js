import { afterEach, expect, it, vi } from 'vitest';
const session = vi.hoisted(() => ({ chatId: 'chat-a', revision: 12, fence: new AbortController() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: session.chatId, revision: session.revision }), getChatViewSignal: () => session.fence.signal }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent } from '../src/state/sqlite-state-store.js';
import { createNpcCardPreferenceEditor } from '../../../multihog/npc-card-preference-editor.js';
import { NPC_CARD_DEFAULTS } from '../../../multihog/npc-card-preferences.js';
import { bindNativeAgentConfiguration, bindNpcRelationshipBars } from '../../../multihog/native-agent-configuration.js';
afterEach(() => vi.unstubAllGlobals());
it('real store retries a lost composite acknowledgement despite rejected queues, then adopts all three authorities', async () => {
    const onboarding = new EventTarget(); Object.assign(onboarding, { checked: false, disabled: false });
    const document = { body: { append: vi.fn() }, createElement: () => ({ style: {}, dataset: {}, setAttribute: vi.fn() }),
        querySelector: selector => selector === '#rt_onboarding_mod_npc_rel_bars' ? onboarding : null, querySelectorAll: () => [] };
    vi.stubGlobal('window', { addEventListener: vi.fn() }); vi.stubGlobal('document', document);
    const revisions = { 'global-config': 1, 'campaign-config': 2, tracker: 3 };
    const values = { 'global-config': { npcMajorWords: 333 }, 'campaign-config': {}, tracker: {} }, requests = [], receipts = new Map();
    const inspection = () => ({ chatId: session.chatId, chatRevision: 12, revisions: { ...revisions }, preferences: {
        ...NPC_CARD_DEFAULTS, ...values['global-config'], ...values['campaign-config'], ...values.tracker } });
    let loseAcknowledgement = true;
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
        if (url === '/api/app-state/status') return new Response(JSON.stringify({ healthy: true }));
        const body = JSON.parse(init.body);
        if (url === '/api/multihog/bootstrap') return new Response(JSON.stringify({ global: { revision: revisions['global-config'], value: values['global-config'] }, campaign: {
            'campaign-config': { revision: revisions['campaign-config'], value: values['campaign-config'] }, tracker: { revision: revisions.tracker, value: values.tracker }, map: { revision: 0, value: {} },
        }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
        if (url === '/api/multihog/npc-card/preferences/inspect') return new Response(JSON.stringify(inspection()));
        if (url === '/api/multihog/campaign/commit') {
            expect(body).toMatchObject({ chatId: 'chat-a', component: 'campaign-config', expectedRevision: 3 });
            expect(body.operations).toEqual([{ type: 'delete', path: 'npcRelationshipBars' }]);
            delete values['campaign-config'].npcRelationshipBars; revisions['campaign-config']++;
            return new Response(JSON.stringify({ revision: revisions['campaign-config'], value: values['campaign-config'] }));
        }
        if (url !== '/api/multihog/npc-card/preferences/commit') throw new Error(`Unexpected request ${url}`);
        requests.push(structuredClone(body));
        if (!receipts.has(body.mutationId)) {
            expect(body).toMatchObject({ expectedChatRevision: 12, expectedGlobalRevision: 1, expectedCampaignRevision: 2, expectedTrackerRevision: 3 });
            values['global-config'].npcMajorWords = body.values.npcMajorWords; values['campaign-config'].npcRelationshipBars = body.values.npcRelationshipBars; values.tracker.npcRelationshipMax = body.values.npcRelationshipMax;
            for (const key of Object.keys(revisions)) revisions[key]++;
            receipts.set(body.mutationId, { ok: true, ...inspection() });
        }
        if (loseAcknowledgement) { loseAcknowledgement = false; throw new Error('lost composite acknowledgement'); }
        return new Response(JSON.stringify(receipts.get(body.mutationId)));
    }));
    await appStateClient.initialize(() => ({ 'Content-Type': 'application/json' })); appStateClient.markNativeLoaded();
    await initializeSqliteStateStore({ chatId: session.chatId });
    const editor = await createNpcCardPreferenceEditor(), changes = { npcMajorWords: 400, npcRelationshipBars: true, npcRelationshipMax: 250 };
    await expect(editor.save(changes)).rejects.toThrow('lost composite acknowledgement');
    expect(readStateComponent('global-config', { fields: ['npcMajorWords'] }).value.npcMajorWords).toBe(333);
    await expect(editor.save({ npcMajorWords: 500 })).rejects.toThrow('Retry the pending');
    expect(await editor.save(changes)).toMatchObject({ ok: true, detached: false });
    expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect(readStateComponent('global-config', { fields: ['npcMajorWords'] })).toMatchObject({ revision: 2, value: { npcMajorWords: 400 } });
    expect(readStateComponent('campaign-config', { fields: ['npcRelationshipBars'] })).toMatchObject({ revision: 3, value: { npcRelationshipBars: true } });
    expect(readStateComponent('tracker', { fields: ['npcRelationshipMax'] })).toMatchObject({ revision: 4, value: { npcRelationshipMax: 250 } });
    expect(requests[0].values).toEqual(changes); expect(requests[0]).not.toHaveProperty('routerModules');
    bindNativeAgentConfiguration(document); bindNpcRelationshipBars(onboarding);
    expect(onboarding.checked).toBe(true); onboarding.checked = false; onboarding.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(readStateComponent('campaign-config', { fields: ['npcRelationshipBars'] }).value.npcRelationshipBars).toBe(false));
    await vi.waitFor(() => expect(onboarding.disabled).toBe(false)); expect(onboarding.checked).toBe(false);
});
