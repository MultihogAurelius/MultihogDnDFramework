import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { composeStateTrackerMessages, executeStateTrackerJob } from '../src/multihog/state-tracker-executor.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { MULTIHOG_COMPONENTS } from '../public/scripts/multihog/schema-registry.js';

const SECRET = 'sk-test-secret-value';

function scriptedProvider(events, capture = {}) {
    return {
        async *dispatch(request) {
            capture.last = request;
            for (const event of events) yield event;
        },
    };
}

describe('server-owned State Tracker execution', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;

    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
    }

    function close() {
        multihog?.close(); multihog = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    }

    function readSecret(_directories, key) {
        return key === 'api_key_openrouter' ? SECRET : '';
    }

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-state-tracker-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Campaign',
            messages: [], mutationId: 'create-chat' });
        fs.writeFileSync(path.join(directories.root, 'secrets.json'), JSON.stringify({ api_key_openrouter: SECRET }));
        multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: 0, mutationId: 'seed-memo',
            operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]\nDay 1, 06:00\n[/TIME]' }],
        });
    });

    afterEach(() => {
        close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function queue() {
        const profile = multihog.saveGenerationProfile({
            name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'create-profile',
        });
        return chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'queue-tracker-turn',
            userMessage: { name: 'Player', is_user: true, mes: 'Walk the bank toward the ford.' },
            profileId: profile.id,
        });
    }

    function finalizeTurn() {
        const queued = queue();
        const pre = multihog.claimNextJob();
        multihog.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({
            runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-tracker-turn',
            payload: { name: 'Narrator', is_user: false, mes: 'Cormac follows the gravel lip downstream.' },
        });
        return queued;
    }

    test('composes a tracker prompt from the committed memo and this turn', () => {
        const queued = finalizeTurn();
        const composed = composeStateTrackerMessages(multihog, chats, multihog.getGenerationRun(queued.runId));
        const blob = composed.messages.map(message => message.content).join('\n');
        expect(blob).toContain('Day 1, 06:00');
        expect(blob).toContain('Walk the bank toward the ford.');
        expect(blob).toContain('Cormac follows the gravel lip downstream.');
        expect(blob).toContain('OUTPUT ONLY CHANGED SECTIONS');
        expect(blob).not.toContain(SECRET);
        expect(composed.messages[0].role).toBe('system');
    });

    test('merges changed memo sections after Narrator finalize', async () => {
        const capture = {};
        const queued = finalizeTurn();
        const worker = new GenerationCoordinator(multihog, {
            chats, lore, directories, readSecret,
            provider: scriptedProvider([
                { type: 'delta', text: '[TIME]\nDay 1, 08:15\n[/TIME]' },
                { type: 'done', finishReason: 'stop' },
            ], capture),
        });
        await worker.waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.jobs.find(job => job.kind === 'state-tracker')).toMatchObject({ status: 'succeeded' });
        expect(run.jobs.find(job => job.kind === 'lorebook-agent')).toMatchObject({
            required: true, status: 'succeeded', output: expect.objectContaining({ skipped: 'not_due' }),
        });
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toContain('Day 1, 08:15');
        expect(JSON.stringify(capture.last.messages)).not.toContain(SECRET);
        expect(capture.last.profile.config.stream).toBe(false);
    });

    test('treats NO_CHANGES_DETECTED as a successful no-op', async () => {
        const queued = finalizeTurn();
        const worker = new GenerationCoordinator(multihog, {
            chats, lore, directories, readSecret,
            provider: scriptedProvider([
                { type: 'delta', text: 'NO_CHANGES_DETECTED' },
                { type: 'done', finishReason: 'stop' },
            ]),
        });
        await worker.waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'state-tracker'))
            .toMatchObject({ status: 'succeeded', output: expect.objectContaining({ changed: false }) });
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toContain('Day 1, 06:00');
    });

    function claimTracker() {
        const queued = finalizeTurn();
        new GenerationCoordinator(multihog, { chats, lore }).runOnce();
        const job = multihog.claimNextJob({ kinds: ['state-tracker'], leaseMs: 180_000 });
        expect(job).not.toBeNull();
        return { queued, job };
    }

    test('cannot overwrite a memo edited while the provider was running', async () => {
        const { queued, job } = claimTracker();
        const provider = { async *dispatch() {
            const live = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
            multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId,
                component: MULTIHOG_COMPONENTS.TRACKER, expectedRevision: live.revision,
                mutationId: 'concurrent-hand-edit',
                operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]\nHand edit must survive\n[/TIME]' }] });
            yield { type: 'delta', text: '[TIME]\nDay 1, 09:00\n[/TIME]' };
        } };
        await expect(executeStateTrackerJob({ repository: multihog, chats, lore, job, provider,
            directories, readSecret })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toContain('Hand edit must survive');
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    test('rolls back memo, history and job acknowledgement together before commit', async () => {
        const { queued, job } = claimTracker();
        const before = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        const history = multihog.listTrackerHistory(chat.chatId);
        const events = multihog.listEvents();
        multihog.testHooks.beforeCommit = () => { throw new Error('injected atomic completion failure'); };
        await expect(executeStateTrackerJob({ repository: multihog, chats, lore, job,
            provider: scriptedProvider([{ type: 'delta', text: '[TIME]\nDay 1, 09:00\n[/TIME]' }]),
            directories, readSecret })).rejects.toThrow('injected atomic completion failure');
        delete multihog.testHooks.beforeCommit;
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER)).toEqual(before);
        expect(multihog.listTrackerHistory(chat.chatId)).toEqual(history);
        expect(multihog.listEvents()).toEqual(events);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    test('one invalid owning-field write rolls back every component and job status', () => {
        const { queued, job } = claimTracker();
        const before = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output: { changed: true },
            componentWrites: [
                { component: 'tracker', expectedRevision: before.revision,
                    operations: [{ type: 'set', path: 'currentMemo', value: 'must roll back' }] },
                { component: 'map', expectedRevision: 0,
                    operations: [{ type: 'set', path: 'currentMemo', value: 'wrong owner' }] },
            ] })).toThrow('does not own currentMemo');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER)).toEqual(before);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    test('an interrupted acknowledgement retries the same committed result without rewriting state', () => {
        const { queued, job } = claimTracker();
        const before = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        const request = { jobId: job.id, leaseToken: job.leaseToken, output: { changed: true },
            componentWrites: [{ component: 'tracker', expectedRevision: before.revision,
                operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]\nDay 1, 09:00\n[/TIME]' }] }] };
        multihog.testHooks.afterCommit = () => { throw new Error('acknowledgement interrupted'); };
        expect(() => multihog.completeJob(request)).toThrow('acknowledgement interrupted');
        delete multihog.testHooks.afterCommit;
        const committed = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        const history = multihog.listTrackerHistory(chat.chatId);
        const retried = multihog.completeJob(request);
        expect(retried.id).toBe(queued.runId);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER)).toEqual(committed);
        expect(multihog.listTrackerHistory(chat.chatId)).toEqual(history);
        expect(retried.jobs.find(item => item.id === job.id)).toMatchObject({ status: 'succeeded',
            output: { changed: true, componentRevisions: { tracker: before.revision + 1 } } });
    });
});
