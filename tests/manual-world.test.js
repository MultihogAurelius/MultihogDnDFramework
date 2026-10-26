import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executeWorldProgressionJob } from '../src/multihog/world-progression-executor.js';

describe('durable manual World Progression', () => {
    let directories, app, chats, lore, state, chat, profile;
    function open() {
        app = new AppStateRepository(directories.root); lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(directories.root);
    }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function field(component, key, value) {
        const scope = component === 'global-config' ? 'global' : 'campaign', scopeId = scope === 'global' ? 'current' : chat.chatId;
        state.commitComponent({ scope, scopeId, component, mutationId: crypto.randomUUID(),
            expectedRevision: state.getComponent(scope, scopeId, component).revision, operations: [{ type: 'set', path: key, value }] });
    }
    function request(options = {}) { return { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        mutationId: 'manual-world', profileId: profile.id, expectedProfileRevision: profile.revision, options }; }
    function provider(capture = []) { return { async *dispatch(input) {
        capture.push(input); yield { type: 'delta', text: '## Old Ward\nTrade slows.\n\n## Wider Currents\nCredit tightens.' };
        yield { type: 'done', finishReason: 'stop' };
    } }; }
    const worker = capture => new GenerationCoordinator(state, { chats, lore, directories,
        provider: provider(capture), readSecret: () => 'fixture-secret' });
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-world-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Manual world', mutationId: 'create', messages: [] });
        profile = state.saveGenerationProfile({ name: 'World', provider: 'openai', config: { model: 'frozen-model' },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        field('global-config', 'worldProgressionEnabled', false);
        field('global-config', 'worldProgressionSystemPrompt', 'Queued custom world policy for {periodLabel}.');
        field('tracker', 'currentMemo', '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]');
        lore.replaceBook('Renamed atlas', { entries: { 0: { comment: 'Old Ward', content: 'Canal-side ward.',
            extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });

    test.each([100, 2000])('manual reporting consumes a reached due time but preserves a future due time %s', async due => {
        field('scheduler', 'worldProgressionNextDueAtMinutes', due);
        const queued = chats.queueWorldTask(request());
        await worker([]).waitForIdle();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.worldProgressionNextDueAtMinutes).toBe(due > 1800 ? due : -1);
    });
    test('runs explicitly while disabled, survives restart, and commits a report without chat changes or narrator calls', async () => {
        const input = request({ instruction: 'Consider tariff pressure.' });
        const queued = chats.queueWorldTask(input);
        expect(chats.queueWorldTask(input).runId).toBe(queued.runId);
        expect(state.getGenerationRun(queued.runId).jobs.map(row => row.kind)).toEqual(['world-progression']);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.worldProgressionLastFiredPeriodLabel).toBeUndefined();
        close(); open();
        field('global-config', 'worldProgressionSystemPrompt', 'Do not use the later policy.');
        const capture = []; await worker(capture).waitForIdle();
        expect(capture).toHaveLength(1);
        expect(capture[0].profile.config.model).toBe('frozen-model');
        expect(capture[0].messages[0].content).toContain('Queued custom world policy');
        expect(capture[0].messages[0].content).toContain('Consider tariff pressure.');
        const run = state.getGenerationRun(queued.runId);
        expect(run.status).toBe('finalized');
        expect(run.jobs[0].output).toMatchObject({ ok: true, selectedLocations: ['Old Ward'] });
        expect(lore.catalog({ scopeId: chat.chatId }).filter(row => row.isWorldReport)).toHaveLength(1);
        expect(lore.getScopeState(chat.chatId).value.activeWorldKeys).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.worldProgressionLastFiredPeriodLabel).toBe(run.jobs[0].output.periodLabel);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
        expect(chats.queueWorldTask(input).runId).toBe(queued.runId);
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test.each([null, [], { prompt: 'Browser prompt' }, { messages: [] }, { periodLabel: 'Day 99' },
        { instruction: 3 }, { instruction: 'é'.repeat(32769) }])('rejects browser authority and invalid input (case %#)', options => {
        expect(() => chats.queueWorldTask(request(options))).toThrow(expect.objectContaining({ code: 'INVALID_AGENT_OPTIONS' }));
        expect(state.database.prepare('SELECT count(*) AS count FROM multihog_generation_runs').get().count).toBe(0);
    });

    test('requires a successfully loaded revisioned chat, matching profile, and committed time', () => {
        for (const patch of [{ expectedRevision: undefined }, { expectedProfileRevision: undefined }, { expectedRevision: 99 },
            { expectedProfileRevision: 99 }, { loadToken: 'invalid' }]) expect(() => chats.queueWorldTask({ ...request(), ...patch })).toThrow();
        field('tracker', 'currentMemo', 'No time available.');
        expect(() => chats.queueWorldTask(request())).toThrow(expect.objectContaining({ code: 'WORLD_TIME_REQUIRED' }));
    });

    test('holds the next-turn barrier while pending and refuses a memo changed after queueing before provider dispatch', async () => {
        const queued = chats.queueWorldTask(request());
        expect(() => chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'premature', userMessage: { is_user: true, mes: 'Next turn' } }))
            .toThrow(expect.objectContaining({ code: 'TURN_BARRIER_PENDING' }));
        field('tracker', 'currentMemo', '[TIME]\nCurrent Time: 08:00 AM, Day 3\n[/TIME]');
        const job = state.claimNextJob({ kinds: ['world-progression'] });
        const capture = [];
        await expect(executeWorldProgressionJob({ repository: state, chats, lore, directories, job,
            provider: provider(capture), readSecret: () => 'fixture-secret' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(capture).toEqual([]);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
    });
});
