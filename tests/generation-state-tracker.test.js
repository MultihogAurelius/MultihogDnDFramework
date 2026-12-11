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

    test.each([
        [true, 'state_tracker', true],
        [true, 'regex', false],
        [false, 'state_tracker', false],
    ])('includes relationship commands according to the queued configuration (%s, %s)', (enabled, mode, expected) => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
            expectedRevision: 0, mutationId: 'relationship-policy',
            operations: [{ type: 'set', path: 'npcRelationshipBars', value: enabled }] });
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            expectedRevision: 0, mutationId: 'relationship-preferences',
            operations: [{ type: 'set', path: 'npcRelationshipUpdateMode', value: mode }] });
        const queued = finalizeTurn();
        const composed = composeStateTrackerMessages(multihog, chats, multihog.getGenerationRun(queued.runId));
        expect(composed.relationshipCommands).toBe(expected);
        expect(composed.messages[0].content.includes('## RELATIONSHIP DELTA COMMANDS')).toBe(expected);
        expect(composed.messages[0].content.includes('If only relationships changed, output the [RELATIONS] block by itself.')).toBe(expected);
    });

    test('keeps queued prompt policy while reading newly committed Tracker state', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
            expectedRevision: 0, mutationId: 'original-tracker-policy',
            operations: [{ type: 'set', path: 'systemPromptTemplate', value: 'Original immutable Tracker instruction' }] });
        const queued = finalizeTurn();
        const global = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG,
            expectedRevision: global.revision, mutationId: 'new-tracker-policy',
            operations: [{ type: 'set', path: 'systemPromptTemplate', value: 'Instruction for future turns only' }] });
        const tracker = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: tracker.revision, mutationId: 'new-committed-state',
            operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]\nDay 1, 07:00\n[/TIME]' }] });
        const composed = composeStateTrackerMessages(multihog, chats, multihog.getGenerationRun(queued.runId));
        expect(composed.messages[0].content).toBe('Original immutable Tracker instruction');
        expect(composed.messages[1].content).toContain('Day 1, 07:00');
        expect(composed.messages[1].content).not.toContain('Day 1, 06:00');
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

    test('commits the defeated-combat display archive with its memo and retains it after restart', async () => {
        const queued = finalizeTurn();
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: scriptedProvider([{ type: 'delta', text: '[COMBAT]\nCOMBAT ROUND 2\nBandit: 0/18 HP\nStatus: Defeated\nGhoul: 10/20 HP\nStatus: Healthy\n[/COMBAT]' }]) });
        await worker.waitForIdle();
        const job = multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'state-tracker');
        const tracker = multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER);
        expect(tracker.value.currentMemo).toContain('Ghoul: 10/20 HP'); expect(tracker.value.currentMemo).not.toContain('Bandit:');
        expect(tracker.value.combatDefeatedUi.map(row => row.name)).toEqual(['Bandit']);
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Independent', mutationId: 'other-campaign' });
        expect(multihog.getComponent('campaign', other.chatId, MULTIHOG_COMPONENTS.TRACKER).value).not.toHaveProperty('combatDefeatedUi');
        close(); open();
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER)).toEqual(tracker);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status).toBe('succeeded');
        const undone = multihog.changeTrackerHistory({ chatId: chat.chatId, expectedRevision: tracker.revision,
            mutationId: 'combat-undo', token: multihog.listTrackerHistory(chat.chatId).token, action: 'undo' });
        expect(undone.value).not.toHaveProperty('combatDefeatedUi'); expect(undone.value.currentMemo).not.toContain('Ghoul:');
        const redone = multihog.changeTrackerHistory({ chatId: chat.chatId, expectedRevision: undone.revision,
            mutationId: 'combat-redo', token: multihog.listTrackerHistory(chat.chatId).token, action: 'redo' });
        expect(redone.value.combatDefeatedUi).toEqual(tracker.value.combatDefeatedUi); expect(redone.value.currentMemo).toBe(tracker.value.currentMemo);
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

    function manualRequest(options = { mode: 'direct', instruction: 'Set time to morning.' }) {
        const profile = multihog.saveGenerationProfile({ name: 'Manual Tracker', provider: 'openrouter',
            config: { model: 'manual/model' }, secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0, mutationId: 'manual-profile' });
        const identity = chats.getLoadIdentity(chat.chatId);
        return { chatId: chat.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken,
            profileId: profile.id, expectedProfileRevision: profile.revision, mutationId: 'queue-manual', options };
    }

    test('queues one manual task idempotently without creating a chat message or draft', async () => {
        const request = manualRequest();
        const queued = chats.queueTrackerTask(request);
        expect(chats.queueTrackerTask(request)).toEqual(queued);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(0);
        expect(multihog.getGenerationRun(queued.runId)).toMatchObject({ mode: 'manual', draft: null,
            assistantMessageId: null, status: 'streaming' });
        const capture = {};
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: scriptedProvider([{ type: 'delta', text: '[TIME]\nDay 1, 09:00\n[/TIME]' }], capture) });
        await worker.waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(capture.last.messages[1].content).toContain('Set time to morning.');
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: request.expectedRevision, messages: [] });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('09:00');
    });

    test.each([1, 0])('preserves character setup after deleting turns and retaining %i messages', async keepCount => {
        const greeted = chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, mutationId: 'native-greeting',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'Welcome.' } }],
        });
        const request = manualRequest({ mode: 'character-setup', instruction: 'Create a character named Aster.', systemPromptMode: 'modules_only' });
        const setup = chats.queueTrackerTask(request);
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: scriptedProvider([{ type: 'delta', text: '[CHARACTER]\nAster: 10/10 HP\n[/CHARACTER]' }]) });
        await worker.waitForIdle();
        expect(multihog.getGenerationRun(setup.runId)).toMatchObject({ status: 'finalized', selectedVariantId: null });
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: greeted.revision, messages: [expect.objectContaining({ mes: 'Welcome.' })] });
        const initial = multihog.getComponent('campaign', chat.chatId, 'tracker');
        expect(initial.value.currentMemo).toContain('Aster: 10/10 HP');
        expect(multihog.listEvents({ chatId: chat.chatId }).filter(event => event.type === 'character:setup')).toEqual([
            expect.objectContaining({ generationId: setup.runId, messageId: null, variantId: null,
                componentRevisions: expect.objectContaining({ tracker: initial.revision }) }),
        ]);
        const playerCard = { name: 'Aster', bio: 'A traveler.' };
        const savedCard = multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: initial.revision,
            mutationId: 'setup-player-card', operations: [{ type: 'set', path: 'playerCharacter', value: playerCard }],
        });

        const adventure = chats.commitChat({
            chatId: chat.chatId, expectedRevision: greeted.revision, loadToken: greeted.loadToken, mutationId: 'first-adventure',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'Aster is wounded.' } }],
        });
        const [greeting, reply] = chats.getChat(chat.chatId).messages;
        const variantId = chats.listMessageVariants({ chatId: chat.chatId, messageId: reply.message_id }).selectedVariantId;
        multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: savedCard.revision, variantId,
            mutationId: 'adventure-damage', operations: [{ type: 'set', path: 'currentMemo', value: initial.value.currentMemo.replace('10/10 HP', '7/10 HP') }],
        });
        const kept = [greeting].slice(0, keepCount);
        chats.commitChat({
            chatId: chat.chatId, expectedRevision: adventure.revision, loadToken: adventure.loadToken, mutationId: 'rewind-adventure',
            operations: [{ type: 'snapshot.replace', messages: kept, allowClear: keepCount === 0 }],
        });
        expect(chats.getChat(chat.chatId).messages).toEqual(kept);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value).toMatchObject({
            currentMemo: initial.value.currentMemo, playerCharacter: playerCard,
        });
    });

    test('freezes committed prompts and profile choices across restart', async () => {
        const request = manualRequest();
        const queued = chats.queueTrackerTask(request);
        const frozen = multihog.getGenerationRun(queued.runId).promptSnapshot.manualPlan.system;
        multihog.saveGenerationProfile({ id: request.profileId, name: 'Changed', provider: 'openrouter',
            config: { model: 'changed/model' }, secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: request.expectedProfileRevision, mutationId: 'change-manual-profile' });
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config',
            expectedRevision: 0, mutationId: 'change-manual-system',
            operations: [{ type: 'set', path: 'systemPromptTemplate', value: 'New prompt for the next task.' }] });
        close(); open();
        const capture = {};
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: scriptedProvider([{ type: 'delta', text: 'NO_CHANGES_DETECTED' }], capture) });
        await worker.waitForIdle();
        expect(capture.last.profile.config.model).toBe('manual/model');
        expect(capture.last.messages[0].content).toBe(frozen);
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
    });

    test('manual updates freeze verified bounded prior memo history', async () => {
        let revision = multihog.getComponent('campaign', chat.chatId, 'tracker').revision;
        for (const memo of ['[TIME]\nHistorical dawn\n[/TIME]', '[TIME]\nCurrent morning\n[/TIME]']) {
            const result = multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
                expectedRevision: revision, mutationId: `memo-${revision}`,
                operations: [{ type: 'set', path: 'currentMemo', value: memo }] });
            revision = result.revision;
        }
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: 0, mutationId: 'prior-memo-count',
            operations: [{ type: 'set', path: 'trackerHistoryCount', value: 2 }] });
        const queued = chats.queueTrackerTask(manualRequest({ mode: 'update' }));
        expect(multihog.getGenerationRun(queued.runId).promptSnapshot.manualPlan.priorMemos)
            .toEqual(['[TIME]\nHistorical dawn\n[/TIME]']);
        const capture = {};
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: scriptedProvider([{ type: 'delta', text: 'NO_CHANGES_DETECTED' }], capture) });
        await worker.waitForIdle();
        expect(capture.last.messages[1].content).toContain('TRACKER STATE -1\n[TIME]\nHistorical dawn');
        expect(capture.last.messages[1].content).toContain('Current morning');
    });

    test('corrupt history cannot become a manual prompt or partially queued job', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: multihog.getComponent('campaign', chat.chatId, 'tracker').revision, mutationId: 'history-before-corruption',
            operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]\nMorning\n[/TIME]' }] });
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: 0, mutationId: 'corrupt-history-count',
            operations: [{ type: 'set', path: 'trackerHistoryCount', value: 2 }] });
        multihog.database.prepare('UPDATE history_blobs SET compressed_payload = ?').run(Buffer.from('corrupt'));
        expect(() => chats.queueTrackerTask(manualRequest({ mode: 'update' }))).toThrow('history failed integrity');
        expect(multihog.database.prepare('SELECT count(*) AS n FROM multihog_generation_runs').get().n).toBe(0);
    });

    test('a full audit processes immutable chunks chronologically from the last acknowledged memo', async () => {
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'audit-story', operations: Array.from({ length: 4 }, (_, i) => ({ type: 'message.append',
                payload: { is_user: i % 2 === 0, mes: `Record ${i}: ${'narrative '.repeat(600)}` } })) });
        chat = { ...chat, revision: seeded.revision, loadToken: seeded.loadToken };
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: 0, mutationId: 'audit-budget', operations: [{ type: 'set', path: 'fullAuditMaxTokens', value: 4000 }] });
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config',
            expectedRevision: 0, mutationId: 'audit-template', operations: [{ type: 'set', path: 'systemPromptTemplate', value: 'Audit carefully.' }] });
        const queued = chats.queueTrackerTask(manualRequest({ mode: 'audit' }));
        expect(queued.chunks).toBeGreaterThan(1);
        let chunk = 0;
        const requests = [];
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: { async *dispatch(request) {
                requests.push(request.messages[1].content);
                chunk++;
                yield { type: 'delta', text: `[TIME]\nAudited chunk ${chunk}\n[/TIME]` };
            } } });
        await worker.waitForIdle({ maxIterations: 100 });
        expect(chunk).toBe(queued.chunks);
        expect(requests[1]).toContain('Audited chunk 1');
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.getChat(chat.chatId).messages).toHaveLength(4);
    });

    test('manual failures without an assistant variant remain required barriers, not discarded Narrator failures', () => {
        const queued = chats.queueTrackerTask(manualRequest());
        const job = multihog.claimNextJob({ kinds: ['state-tracker'] });
        multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
            error: { code: 'MANUAL_FAILED', message: 'Please retry.' } });
        multihog.database.prepare("UPDATE multihog_generation_jobs SET status = 'failed', attempt_count = 4 WHERE id = ?").run(job.id);
        multihog.database.prepare("UPDATE multihog_generation_runs SET status = 'barrier_failed' WHERE id = ?").run(queued.runId);
        const identity = chats.getLoadIdentity(chat.chatId);
        expect(() => chats.queueGeneration({ chatId: chat.chatId, expectedRevision: identity.revision,
            loadToken: identity.loadToken, mutationId: 'blocked-after-manual', userMessage: { is_user: true, mes: 'Continue' } }))
            .toThrow('Required post-turn work failed');
        const retried = multihog.retryGeneration(queued.runId, { expectedRevision: identity.revision, mutationId: 'retry-manual' });
        expect(retried.run.status).toBe('streaming');
    });

    test('deadline, archive and delta changes commit with a manual no-change result', async () => {
        const quests = [{ id: 'deadline', title: 'Deliver before dawn', status: 'active', auto_fail: true,
            accepted_time: 'Day 1, 01:00', deadline_time: 'Day 1, 05:00', objectives: [] }];
        const memo = `[TIME]\nDay 1, 06:00\n[/TIME]\n[QUESTS]\n${JSON.stringify(quests)}\n[/QUESTS]`;
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: 1, mutationId: 'seed-expired-quest', operations: [
                { type: 'set', path: 'currentMemo', value: memo }, { type: 'set', path: 'quests', value: quests },
            ] });
        const queued = chats.queueTrackerTask(manualRequest());
        const capture = {};
        const worker = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: scriptedProvider([{ type: 'delta', text: 'NO_CHANGES_DETECTED' }], capture) });
        await worker.waitForIdle();
        expect(capture.last.messages[1].content).not.toContain('Deliver before dawn');
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value).toMatchObject({
            quests: [{ ...quests[0], status: 'failed' }], lastDelta: expect.stringContaining('delta-removed'),
        });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).not.toContain('[QUESTS]');
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value).not.toHaveProperty('historyIndex');
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
    });

    test('invalid manual output fails rather than acknowledging an empty or malformed response', async () => {
        chats.queueTrackerTask(manualRequest());
        const job = multihog.claimNextJob({ kinds: ['state-tracker'] });
        await expect(executeStateTrackerJob({ repository: multihog, chats, lore, job, directories, readSecret,
            provider: scriptedProvider([{ type: 'delta', text: 'Here is a summary, without any memo.' }]) }))
            .rejects.toMatchObject({ code: 'TRACKER_INVALID_OUTPUT' });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').revision).toBe(1);
    });

    test('manual tasks bound to a selected swipe can stop without undoing acknowledged chunks', () => {
        const turn = finalizeTurn();
        const prior = multihog.getGenerationRun(turn.runId);
        // This fixture isolates the manual task from the preceding completed turn barrier.
        multihog.database.prepare("UPDATE multihog_generation_jobs SET status = 'succeeded' WHERE run_id = ?").run(turn.runId);
        multihog.database.prepare("UPDATE multihog_generation_runs SET status = 'finalized' WHERE id = ?").run(turn.runId);
        const queued = chats.queueTrackerTask(manualRequest());
        expect(multihog.getGenerationRun(queued.runId).selectedVariantId).toBe(prior.selectedVariantId);
        const before = multihog.getComponent('campaign', chat.chatId, 'tracker');
        const result = multihog.abortGeneration(queued.runId, { expectedRevision: queued.revision, mutationId: 'stop-manual' });
        expect(result.run.status).toBe('aborted');
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker')).toEqual(before);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(2);
    });

    test('rejects raw prompt overrides, stale profiles and missing chat load tokens', () => {
        const request = manualRequest();
        expect(() => chats.queueTrackerTask({ ...request, options: { systemPrompt: 'Browser override' } })).toThrow('Invalid manual Tracker options');
        expect(() => chats.queueTrackerTask({ ...request, expectedProfileRevision: 900 })).toThrow('profile changed');
        expect(() => chats.queueTrackerTask({ ...request, loadToken: null })).toThrow();
        expect(multihog.database.prepare('SELECT count(*) AS n FROM multihog_generation_runs').get().n).toBe(0);
    });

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
            provider: scriptedProvider([{ type: 'delta', text: '[TIME]\nDay 1, 09:00\n[/TIME]\n[COMBAT]\nBandit: 0/18 HP\nStatus: Defeated\n[/COMBAT]' }]),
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
