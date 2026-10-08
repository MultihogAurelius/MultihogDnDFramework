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
import { executeLorebookAgentJob } from '../src/multihog/lorebook-agent-executor.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('durable manual Lorebook Agent foundation', () => {
    let directories, app, chats, lore, state, chat, profile, id;
    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        state = new MultihogRepository(directories.root);
    }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function field(component, key, value) {
        const scope = component === 'global-config' ? 'global' : 'campaign';
        const scopeId = scope === 'global' ? 'current' : chat.chatId;
        return state.commitComponent({ scope, scopeId, component, mutationId: crypto.randomUUID(),
            expectedRevision: state.getComponent(scope, scopeId, component).revision,
            operations: [{ type: 'set', path: key, value }] });
    }
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-lorebook-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Manual lore', mutationId: 'create',
            messages: [{ is_user: true, mes: 'Old question.' }, { is_user: false, mes: 'Old answer.' },
                { is_user: true, mes: 'Recent question.' }, { is_user: false, mes: 'Recent answer.' }] });
        profile = state.saveGenerationProfile({ name: 'Lorebook', provider: 'openai', config: { model: 'frozen-lore-model' },
            secretRefs: { apiKey: 'api_key_openai' }, mutationId: 'profile', expectedRevision: 0 });
        field('global-config', 'routerEnabled', false);
        field('global-config', 'routerPaused', true);
        field('global-config', 'routerRunEvery', 999);
        lore.replaceBook('Human readable people', { entries: { 0: { uid: 0, comment: 'Sera Venn', key: ['Sera', 'Captain Venn'],
            content: 'Captain of the watch.', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
        id = lore.catalog({ scopeId: chat.chatId })[0].id;
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function request(options = {}) { return { chatId: chat.chatId, expectedRevision: chat.revision,
        loadToken: chat.loadToken, profileId: profile.id, expectedProfileRevision: profile.revision,
        mutationId: 'manual-lore', options }; }
    function worker(captures = []) { return new GenerationCoordinator(state, { chats, lore, directories,
        readSecret: () => 'fixture-secret', provider: { async *dispatch(input) {
            captures.push(input);
            yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ update: [{ id, content: 'A trusted ally.' }] }) };
        } } }); }

    test('freezes committed context and profile, survives restart and commits without appending chat messages', async () => {
        const input = request({ mode: 'direct', instruction: 'Record the new alliance with {{user}} literally.', lookback: 1 });
        const queued = chats.queueLorebookTask(input);
        expect(chats.queueLorebookTask(input)).toEqual(queued);
        const frozen = state.getGenerationRun(queued.runId);
        expect(frozen.jobs.map(job => job.kind)).toEqual(['lorebook-agent']);
        expect(frozen.promptSnapshot.manualLorebook.messageIds).toEqual(chats.getChat(chat.chatId).messages.slice(-2).map(m => m.message_id));
        close(); open();
        field('global-config', 'routerSystemPromptTemplate', 'Later prompt must not replace the queued prompt.');
        const captures = [];
        await worker(captures).waitForIdle();
        const result = state.getGenerationRun(queued.runId);
        expect(result.status).toBe('finalized');
        expect(captures).toHaveLength(1);
        expect(captures[0].profile.config.model).toBe('frozen-lore-model');
        expect(captures[0].messages[0].content).not.toContain('Later prompt must not');
        expect(captures[0].messages[1].content).toContain(`${id} | Sera Venn | Sera; Captain Venn`);
        expect(captures[0].messages[1].content).toContain('Recent answer.');
        expect(captures[0].messages[1].content).not.toContain('Old answer.');
        expect(captures[0].messages[1].content).toContain('{{user}} literally');
        expect(lore.readEntries([id])[0].entry.content).toContain('A trusted ally.');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(result.jobs[0].output).toMatchObject({ changed: true, affectedIds: [id], undoAvailable: true });
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(4);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.routerLastRunChatLength).toBe(4);
        expect(state.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
    });

    test.each([0, 1, null])('manual context honors explicit lookback %s and the since-last-run watermark', lookback => {
        field('scheduler', 'routerLastRunChatLength', 2);
        const queued = chats.queueLorebookTask(request({ lookback }));
        const plan = state.getGenerationRun(queued.runId).promptSnapshot.manualLorebook;
        expect(plan.messageIds).toHaveLength(lookback === 0 ? 0 : 2);
        expect(plan.narrative.includes('Old answer.')).toBe(false);
        expect(plan.narrative.includes('Recent answer.')).toBe(lookback !== 0);
    });

    test.each([
        { transcript: 'Forged story' }, { systemPrompt: 'Forged prompt' }, { mode: 'cleanup' },
        { mode: 'direct', instruction: ' ' }, { instruction: 42 }, { lookback: -1 },
        { lookback: 1.5 }, { lookback: 10001 }, { instruction: 'x'.repeat(65537) },
    ])('rejects unsupported or oversized browser input %#', options => {
        expect(() => chats.queueLorebookTask(request(options))).toThrow(expect.objectContaining({ code: 'INVALID_AGENT_OPTIONS' }));
        expect(state.getActiveGenerationRun(chat.chatId)).toBeNull();
    });

    test('requires current loaded chat and profile revisions', () => {
        expect(() => chats.queueLorebookTask({ ...request(), loadToken: 'bad' })).toThrow();
        expect(() => chats.queueLorebookTask({ ...request(), expectedProfileRevision: profile.revision + 1 }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const renamed = chats.renameChat({ chatId: chat.chatId, name: 'Renamed', expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'rename' });
        expect(() => chats.queueLorebookTask(request())).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(chats.queueLorebookTask({ ...request(), expectedRevision: renamed.revision, loadToken: renamed.loadToken }).runId)
            .toEqual(expect.any(String));
    });

    test('queue failure leaves no partial run; one retry produces one job and closes the turn barrier', () => {
        chats.testHooks.beforeCommit = () => { throw new Error('Queue failure'); };
        expect(() => chats.queueLorebookTask(request())).toThrow('Queue failure');
        expect(state.getActiveGenerationRun(chat.chatId)).toBeNull();
        delete chats.testHooks.beforeCommit;
        const queued = chats.queueLorebookTask(request());
        expect(state.getGenerationRun(queued.runId).jobs).toHaveLength(1);
        expect(chats.queueLorebookTask(request())).toEqual(queued);
        expect(() => chats.queueTrackerTask({ ...request(), mutationId: 'other-agent' }))
            .toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
    });

    test('commit failure rolls back lore, scope, watermark and job success together', async () => {
        const queued = chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const before = lore.getBook('Human readable people');
        const scope = lore.getScopeState(chat.chatId);
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const args = { repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch() { yield { type: 'tool_call', name: 'commit',
                arguments: JSON.stringify({ update: [{ id, content: 'A trusted ally.' }], activate: [id] }) }; } } };
        state.testHooks.beforeCommit = () => { throw new Error('Completion failure'); };
        await expect(executeLorebookAgentJob(args)).rejects.toThrow('Completion failure');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human readable people')).toEqual(before);
        expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
        await executeLorebookAgentJob(args);
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toContain(id);
    });

    test('corrupted-primary recovery retains the acknowledged manual job, lore history and receipt', async () => {
        await maintainRecoveryBases(chats);
        const input = request({ mode: 'direct', instruction: 'Record the alliance.', lookback: 1 });
        const queued = chats.queueLorebookTask(input);
        await worker().waitForIdle();
        const expected = lore.readEntries([id])[0];
        const scope = lore.getScopeState(chat.chatId);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable manual lore database');
        recoverUserStateDatabase(directories); open();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueLorebookTask(input).runId).toBe(queued.runId);
        expect(lore.readEntries([id])[0]).toEqual(expected);
        expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.routerLastRunChatLength).toBe(4);
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test.each(['rewrite', 'consolidate'])('generic %s preserves CORE and objective MAP blocks even if omitted or replaced', async verb => {
        const core = '[CORE]\nSpecies: Human\nBody: Tall, dark hair.\n[/CORE]';
        const map = '[MAP]\n{"version":3,"site":"Sera camp","areas":[],"assets":[]}\n[/MAP]';
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'seed-protected-content',
            operations: [{ op: 'replace', id, content: `${core}\nOld story.\n${map}` }] });
        const queued = chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const args = { repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch() {
                const content = verb === 'rewrite' ? 'Condensed story.'
                    : '[CORE]Wrong identity[/CORE]\n[CORE]Second wrong identity[/CORE]\nCondensed story.\n[MAP]Wrong map[/MAP]\n[MAP]Second wrong map[/MAP]';
                yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ [verb]: [verb === 'rewrite'
                    ? { id, content } : { survivor: id, targets: [], content }] }) };
            } } };
        await executeLorebookAgentJob(args);
        const content = lore.readEntries([id])[0].entry.content;
        expect(content).toContain(core);
        expect(content).toContain(map);
        expect(content).toContain('Condensed story.');
        expect(content).not.toContain('Wrong');
        expect(content).not.toContain('wrong');
        expect(content.match(/\[CORE\]/g)).toHaveLength(1);
        expect(content.match(/\[MAP\]/g)).toHaveLength(1);
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
    });
});
