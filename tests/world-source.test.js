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

describe('durable Skeleton Source', () => {
    let directories, app, chats, lore, state, chat, profile;
    function open() {
        app = new AppStateRepository(directories.root); lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(directories.root);
    }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function mapField(key, value) {
        const map = state.getComponent('campaign', chat.chatId, 'map');
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'map', expectedRevision: map.revision,
            mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: key, value }] });
    }
    function request(options = { mode: 'source', lookback: 2 }) {
        return { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, profileId: profile.id,
            expectedProfileRevision: profile.revision, mutationId: 'source-task', options };
    }
    function provider(before = () => {}, text = '"A damp industrial society with stark civic hierarchies."', finish = 'stop') {
        return { async *dispatch(input) { before(input); yield { type: 'delta', text };
            if (finish) yield { type: 'done', finishReason: finish }; } };
    }
    function args(job, implementation = provider()) {
        return { repository: state, chats, lore, directories, job, provider: implementation, readSecret: () => 'fixture-secret' };
    }
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'world-source-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Source', mutationId: 'create', messages: [
            { is_system: true, mes: 'SYSTEM_PRIVATE' }, { is_user: true, name: 'Reader', mes: 'OUTSIDE_LOOKBACK' },
            { is_user: true, name: 'Reader', mes: 'A canal through the works.' },
            { name: 'Narrator', mes: '<think>PRIVATE_REASONING</think>Factories pour smoke.\n[CORE]PRIVATE_CORE[/CORE]\n[MAP]PRIVATE_MAP' },
        ] });
        profile = state.saveGenerationProfile({ name: 'World', provider: 'openai', config: { model: 'frozen-world', stream: true },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        mapField('worldProgressionSkeletonAtmosphereSummary', 'Keep until acknowledged.');
        mapField('worldProgressionSkeletonAtmosphereLookback', 30);
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });

    test('freezes committed message IDs, survives restart, and acknowledges only the summary field without touching chat, timers or lore', async () => {
        const beforeChat = chats.getChat(chat.chatId), beforeMap = state.getComponent('campaign', chat.chatId, 'map');
        const beforeScheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const input = request(), queued = chats.queueWorldTask(input);
        expect(chats.queueWorldTask(input).runId).toBe(queued.runId);
        const plan = state.getGenerationRun(queued.runId).promptSnapshot.manualWorld;
        expect(plan.messages.map(message => message.id)).toEqual(beforeChat.messages.slice(-2).map(message => message.message_id));
        expect(plan.mapRevision).toBe(beforeMap.revision);
        close(); open(); let sent;
        await new GenerationCoordinator(state, { chats, lore, directories,
            provider: provider(input => { sent = input; }), readSecret: () => 'fixture-secret' }).waitForIdle();
        expect(sent.purpose).toBe('world-skeleton-source');
        expect(sent.profile.config).toMatchObject({ model: 'frozen-world', stream: false });
        expect(sent.messages[1].content).toContain('Factories pour smoke');
        expect(sent.messages[1].content).not.toMatch(/OUTSIDE_LOOKBACK|SYSTEM_PRIVATE|PRIVATE_REASONING|PRIVATE_CORE|PRIVATE_MAP/);
        const run = state.getGenerationRun(queued.runId);
        expect(run.status).toBe('finalized');
        expect(run.jobs[0].output).toMatchObject({ ok: true, mode: 'source', summary: 'A damp industrial society with stark civic hierarchies.' });
        expect(state.getComponent('campaign', chat.chatId, 'map')).toMatchObject({ revision: beforeMap.revision + 1,
            value: { ...beforeMap.value, worldProgressionSkeletonAtmosphereSummary: run.jobs[0].output.summary } });
        expect(chats.getChat(chat.chatId)).toEqual(beforeChat);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(beforeScheduler);
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(chats.queueWorldTask(input).runId).toBe(queued.runId);
    });

    test.each([{ mode: 'source', lookback: -1 }, { mode: 'source', lookback: 101 }, { mode: 'source', lookback: 1.5 },
        { mode: 'source', lookback: '3' }, { mode: 'source', messages: [] }, { mode: 'source', instruction: 'forge' },
        { mode: 'source', count: 2 }, { mode: 'report', lookback: 3 }])('rejects invalid source intent %#', options => {
        expect(() => chats.queueWorldTask(request(options))).toThrow(expect.objectContaining({ code: 'INVALID_AGENT_OPTIONS' }));
        expect(state.database.prepare('SELECT count(*) AS n FROM multihog_generation_jobs').get().n).toBe(0);
    });

    test('zero lookback is empty, not the whole chat', () => {
        expect(() => chats.queueWorldTask(request({ mode: 'source', lookback: 0 })))
            .toThrow(expect.objectContaining({ code: 'WORLD_SOURCE_NARRATIVE_REQUIRED' }));
    });

    test.each(['before', 'during'])('does not overwrite intervening map edits %s dispatch', async phase => {
        const queued = chats.queueWorldTask(request()), job = state.claimNextJob({ kinds: ['world-progression'] }); let sent = false;
        if (phase === 'before') mapField('worldProgressionSkeletonAtmosphereSummary', 'Hand edit.');
        await expect(executeWorldProgressionJob(args(job, provider(() => { sent = true;
            if (phase === 'during') mapField('worldProgressionSkeletonAtmosphereSummary', 'Hand edit.');
        })))).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(sent).toBe(phase === 'during');
        expect(state.getComponent('campaign', chat.chatId, 'map').value.worldProgressionSkeletonAtmosphereSummary).toBe('Hand edit.');
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
    });

    test('a commit fault leaves the previous summary intact; retry writes and acknowledges exactly once', async () => {
        const queued = chats.queueWorldTask(request()), job = state.claimNextJob({ kinds: ['world-progression'] });
        const before = state.getComponent('campaign', chat.chatId, 'map');
        state.testHooks.beforeCommit = () => { throw Error('Injected source fault'); };
        await expect(executeWorldProgressionJob(args(job))).rejects.toThrow('Injected source fault');
        delete state.testHooks.beforeCommit;
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(before);
        await executeWorldProgressionJob(args(job));
        expect(state.getComponent('campaign', chat.chatId, 'map').revision).toBe(before.revision + 1);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('succeeded');
        expect(chats.queueWorldTask(request()).runId).toBe(queued.runId);
    });

    test.each(['', '""', '[CORE]forbidden[/CORE]', 'x'.repeat(64 * 1024 + 1)])('rejects empty, protected or oversized summaries %#', async text => {
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] });
        const before = state.getComponent('campaign', chat.chatId, 'map');
        await expect(executeWorldProgressionJob(args(job, provider(() => {}, text)))).rejects.toBeDefined();
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(before);
    });
    test.each(['length', null])('rejects incomplete source output %#', async finish => {
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] });
        await expect(executeWorldProgressionJob(args(job, provider(() => {}, 'Partial', finish))))
            .rejects.toMatchObject({ code: 'WORLD_SOURCE_INCOMPLETE' });
        expect(state.getComponent('campaign', chat.chatId, 'map').value.worldProgressionSkeletonAtmosphereSummary).toBe('Keep until acknowledged.');
    });
});
