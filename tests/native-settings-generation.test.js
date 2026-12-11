import { beforeEach, afterEach, expect, jest, test } from '@jest/globals';
import { beginChatLoad, clearChatIdentity, setLoadedChatIdentity } from '../public/scripts/chat-state-client.js';
import { createNativeSettingsSaveScheduler, registerNativeSettingsFlusher } from '../public/scripts/native-settings-source.js';
import { startServerGeneration, startServerTrackerTask, startServerLorebookTask, startServerEvolutionTask,
    startServerUpdaterTask, startServerWorldTask, startServerArchitectTask, resolvePreferredProfileId,
    resolveUtilityGenerationProfile, resolveNarratorGenerationProfile, syncAgentGenerationProfiles } from '../public/scripts/generation-client.js';
import { startUtilityGeneration } from '../public/scripts/multihog/utility-generation-client.js';
import { registerCsrfTokenSource } from '../public/scripts/multihog/api-fetch.js';

registerCsrfTokenSource(() => ({ 'X-CSRF-Token': 'test-token' }));

let releaseNative;
beforeEach(() => { setLoadedChatIdentity({ chatId: 'chat-a', name: 'A', revision: 2, loadToken: 'loaded-a' }); });
afterEach(() => { releaseNative?.(); releaseNative = null; clearChatIdentity(); });
const source = flush => { releaseNative = registerNativeSettingsFlusher(flush); };
const events = () => ({ addEventListener() {}, close() {} });
const response = { ok: true, status: 202, json: async () => ({ runId: 'run', chatId: 'chat-a', revision: 3, loadToken: 'loaded-next' }) };
const starters = [startServerGeneration, startServerTrackerTask, startServerLorebookTask, startServerEvolutionTask,
    startServerUpdaterTask, startServerWorldTask, startServerArchitectTask];
test.each(starters)('%p waits for the native acknowledgement before dispatch', async start => {
    let acknowledge, started;
    const waiting = new Promise(resolve => { started = resolve; });
    source(() => { started(); return new Promise(resolve => { acknowledge = resolve; }); });
    const fetchImpl = jest.fn(async () => response);
    const pending = start({ text: 'Hello', profileId: 'profile', expectedProfileRevision: 1, fetchImpl,
        eventSourceFactory: events, pollIntervalMs: 0 });
    await waiting; expect(fetchImpl).not.toHaveBeenCalled(); acknowledge(5);
    const result = await pending; expect(fetchImpl).toHaveBeenCalledTimes(1); result.close();
});
test.each([...starters, startUtilityGeneration, resolvePreferredProfileId, resolveUtilityGenerationProfile,
    resolveNarratorGenerationProfile, syncAgentGenerationProfiles])('%p does not contact an endpoint after a native save failure', async start => {
    const error = new Error('Native revision conflict'); source(async () => { throw error; });
    const fetchImpl = jest.fn();
    await expect(start({ text: 'Hello', scope: 'campaign', fetchImpl, eventSourceFactory: events, pollIntervalMs: 0 })).rejects.toBe(error);
    expect(fetchImpl).not.toHaveBeenCalled();
});
test('Narrator queueing flushes the actual pending debounce, without an additional delayed write', async () => {
    const order = [], queue = { revision: 4, pending: false, flush: async () => { order.push('acknowledged'); } };
    const save = jest.fn(async () => { order.push('save'); queue.revision++; });
    const scheduler = createNativeSettingsSaveScheduler({ save, getQueue: () => queue, isReady: () => true, delay: 600 });
    source(scheduler.flush); scheduler.schedule();
    const result = await startServerGeneration({ text: 'Hello', fetchImpl: async () => { order.push('queue'); return response; },
        eventSourceFactory: events, pollIntervalMs: 0 }); result.close();
    expect(order).toEqual(['save', 'acknowledged', 'queue']); expect(save).toHaveBeenCalledTimes(1);
});
test.each([startServerGeneration, startServerTrackerTask, startUtilityGeneration])('%p cannot queue after navigation during a source flush', async start => {
    let acknowledge, started; const waiting = new Promise(resolve => { started = resolve; });
    source(() => { started(); return new Promise(resolve => { acknowledge = resolve; }); });
    const fetchImpl = jest.fn(); const pending = start({ text: 'Hello', scope: 'campaign', fetchImpl });
    await waiting; beginChatLoad('B', 'chat-b'); setLoadedChatIdentity({ chatId: 'chat-b', revision: 1, loadToken: 'loaded-b' }); acknowledge(5);
    await expect(pending).rejects.toMatchObject({ code: 'CHAT_CHANGED' }); expect(fetchImpl).not.toHaveBeenCalled();
});
test.each([startServerTrackerTask, startUtilityGeneration])('%p freezes the requested intent before the native save yields', async start => {
    let acknowledge, started; const waiting = new Promise(resolve => { started = resolve; });
    source(() => { started(); return new Promise(resolve => { acknowledge = resolve; }); });
    const options = { instruction: 'Original' }, intent = { text: 'Original' };
    let body;
    const pending = start({ scope: 'campaign', options, intent, eventSourceFactory: events, pollIntervalMs: 0,
        fetchImpl: async (_url, init) => { body = JSON.parse(init.body); return response; } });
    await waiting; options.instruction = 'Changed'; intent.text = 'Changed'; acknowledge(5);
    const result = await pending; result.close?.();
    if (start === startServerTrackerTask) expect(body.options.instruction).toBe('Original');
    else expect(body.intent.text).toBe('Original');
});
