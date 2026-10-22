import { changeLoreHistory } from './lore-history-intent.js';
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
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('atomic scoped World consolidation', () => {
    let directories, app, chats, lore, state, chat, profile, ids;
    const book = 'Reports without a World suffix';
    function open() { app = new AppStateRepository(directories.root); lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(directories.root); }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function field(component, key, value) {
        const scope = component === 'global-config' ? 'global' : 'campaign', scopeId = scope === 'global' ? 'current' : chat.chatId;
        state.commitComponent({ scope, scopeId, component, expectedRevision: state.getComponent(scope, scopeId, component).revision,
            mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: key, value }] });
    }
    function request(options = { mode: 'consolidate', count: 2 }) { return { chatId: chat.chatId, expectedRevision: chat.revision,
        loadToken: chat.loadToken, profileId: profile.id, expectedProfileRevision: profile.revision, mutationId: 'compress-world', options }; }
    function provider(before = () => {}, failReport = false) { return { async *dispatch(input) {
        before(input); yield { type: 'delta', text: input.purpose === 'world-consolidation' ? '[Days 1–2]\nTariffs changed, then reversed.'
            : failReport ? '' : '## Wider Currents\nCredit tightens.' };
        yield { type: 'done', finishReason: 'stop' };
    } }; }
    function args(job, implementation = provider()) { return { repository: state, chats, lore, directories, job,
        provider: implementation, readSecret: () => 'fixture-secret' }; }
    const reports = () => lore.catalog({ scopeId: chat.chatId }).filter(row => row.isWorldReport);
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'world-consolidation-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open(); chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'World archive', mutationId: 'create', messages: [] });
        profile = state.saveGenerationProfile({ name: 'World', provider: 'openai', config: { model: 'world-model' },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        lore.replaceBook(book, { unknownBookField: 'keep', entries: {
            0: { comment: 'Unrelated title', content: 'Tariffs rise.', key: ['tariffs'], customField: 42,
                extensions: { rpgCategory: 'EVENT', custom: 'keep', rpgWorldProgression: { periodLabel: '06:00 AM, Day 1', selectedLocations: ['Old Ward'] } } },
            1: { comment: 'Another title', content: 'The tariff rise reverses.',
                extensions: { rpgCategory: 'WORLD', rpgWorldProgression: { periodLabel: '06:00 AM, Day 2', selectedLocations: ['New Ward'] } } },
            2: { comment: 'Already compressed', content: 'An existing summary.',
                extensions: { rpgCategory: 'WORLD', rpgWorldProgression: { consolidated: true, periodLabel: 'Earlier era' } } },
            3: { comment: 'Day 9', content: 'Ordinary canon is not a report.', extensions: { rpgCategory: 'WORLD' } },
            4: { comment: 'Seed', content: 'A private seed.', extensions: { rpgSkeleton: true, rpgWorldProgression: {}, rpgCategory: 'LOC' } },
        } }, { scopeId: chat.chatId });
        ids = reports().filter(row => row.label !== 'Already compressed').map(row => row.id);
        const scope = lore.getScopeState(chat.chatId);
        lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: scope.revision, mutationId: 'activate',
            state: { ...scope.value, activeWorldKeys: ids, activeRouterKeys: ids, pinnedRouterKeys: [ids[1]], keywordActivatedKeys: [ids[1]] } });
        field('global-config', 'worldProgressionEnabled', false);
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });

    test('uses metadata, preserves the survivor ID and unknown fields, and acknowledges activation/deletion/history together after restart', async () => {
        const input = request(), beforeChat = chats.getChat(chat.chatId), beforeScheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const queued = chats.queueWorldTask(input); expect(chats.queueWorldTask(input).runId).toBe(queued.runId);
        close(); open();
        let sent;
        await new GenerationCoordinator(state, { chats, lore, directories, provider: provider(input => { sent = input; }),
            readSecret: () => 'fixture-secret' }).waitForIdle();
        expect(sent.purpose).toBe('world-consolidation');
        expect(sent.messages[1].content).toContain('Tariffs rise');
        expect(sent.messages[1].content).not.toMatch(/Ordinary canon|private seed|existing summary/);
        const run = state.getGenerationRun(queued.runId);
        expect(run.status).toBe('finalized');
        expect(run.jobs[0].output).toMatchObject({ ok: true, mode: 'consolidate', count: 2, survivorId: ids[0], affectedIds: ids });
        expect(run.jobs[0].output.affectedIds).toEqual(ids);
        const survivor = lore.readEntries([ids[0]])[0].entry;
        expect(survivor).toMatchObject({ customField: 42, key: ['tariffs'], extensions: { custom: 'keep', rpgWorldProgression: {
            consolidated: true, sourceIds: ids, selectedLocations: ['Old Ward', 'New Ward'] } } });
        expect(lore.readEntries([ids[1]])).toEqual([]);
        for (const key of ['activeWorldKeys', 'activeRouterKeys', 'pinnedRouterKeys', 'keywordActivatedKeys'])
            expect(lore.getScopeState(chat.chatId).value[key]).toEqual([ids[0]]);
        expect(lore.getBook(book).unknownBookField).toBe('keep');
        expect(lore.getBook(book).entries[3].content).toContain('Ordinary canon');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(chats.getChat(chat.chatId)).toEqual(beforeChat);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(beforeScheduler);
        expect(chats.queueWorldTask(input).runId).toBe(queued.runId);
        expect(() => chats.queueWorldTask({ ...input, mutationId: 'another-compression' }))
            .toThrow(expect.objectContaining({ code: 'WORLD_CONSOLIDATION_TARGETS_REQUIRED' }));
    });

    test.each([{ mode: 'consolidate', count: 1 }, { mode: 'consolidate', count: 129 }, { mode: 'consolidate', count: 2.5 },
        { mode: 'consolidate', count: '2' }, { mode: 'consolidate', instruction: 'Forge report' }, { mode: 'report', count: 2 },
        { mode: 'consolidate', ids: ['WORLD:999'] }, { mode: 'unknown' }])('rejects unbounded or browser-selected targets (case %#)', options => {
        expect(() => chats.queueWorldTask(request(options))).toThrow(expect.objectContaining({ code: 'INVALID_AGENT_OPTIONS' }));
    });

    test.each(['book', 'scope', 'association'])('rejects %s drift after queueing before provider dispatch', async kind => {
        const queued = chats.queueWorldTask(request());
        if (kind === 'book') { const changed = lore.getBook(book); changed.entries[0].content += ' Hand edit.'; lore.replaceBook(book, changed); }
        else if (kind === 'association') lore.replaceBook('New empty book', { entries: {} }, { scopeId: chat.chatId });
        else { const scope = lore.getScopeState(chat.chatId); lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: scope.revision,
            mutationId: 'changed-scope', state: { ...scope.value, activeWorldKeys: [] } }); }
        let sent = false; const job = state.claimNextJob({ kinds: ['world-progression'] });
        await expect(executeWorldProgressionJob(args(job, provider(() => { sent = true; })))).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(sent).toBe(false); expect(reports()).toHaveLength(3); expect(lore.listHistory(chat.chatId)).toEqual([]);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
    });

    test.each(['before', 'during'])('refuses a shared report book %s provider dispatch', async phase => {
        chats.queueWorldTask(request());
        if (phase === 'before') lore.attachBookToScope('foreign-scope', book);
        const job = state.claimNextJob({ kinds: ['world-progression'] });
        let sent = false;
        await expect(executeWorldProgressionJob(args(job, provider(() => { sent = true; lore.attachBookToScope('foreign-scope', book); }))))
            .rejects.toMatchObject({ code: phase === 'before' ? 'WORLD_REPORT_SCOPE_CONFLICT' : 'JOB_LORE_SCOPE_CONFLICT' });
        expect(sent).toBe(phase === 'during'); expect(lore.readEntries(ids)).toHaveLength(2); expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test.each(['MAP', 'CORE'])('never sends or deletes protected %s report content', async tag => {
        const changed = lore.getBook(book); changed.entries[1].content += `\n[${tag}]private bytes`; lore.replaceBook(book, changed);
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] }); let sent = false;
        await expect(executeWorldProgressionJob(args(job, provider(() => { sent = true; })))).rejects.toMatchObject({ code: 'WORLD_CONSOLIDATION_PROTECTED_CONTENT' });
        expect(sent).toBe(false); expect(lore.readEntries(ids)).toHaveLength(2);
    });

    test('rolls back merged bodies, deletions, activations, history and acknowledgement on a commit fault, then retries once', async () => {
        const queued = chats.queueWorldTask(request()), job = state.claimNextJob({ kinds: ['world-progression'] });
        const scope = lore.getScopeState(chat.chatId), before = lore.getBook(book);
        state.testHooks.beforeCommit = () => { throw new Error('Injected compression fault'); };
        await expect(executeWorldProgressionJob(args(job))).rejects.toThrow('Injected compression fault'); delete state.testHooks.beforeCommit;
        expect(lore.getBook(book)).toEqual(before); expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(lore.listHistory(chat.chatId)).toEqual([]); expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
        await executeWorldProgressionJob(args(job)); expect(reports()).toHaveLength(2); expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });

    test('automatic backlog compression and the following report are one commit, using a virtual compressed history', async () => {
        field('tracker', 'currentMemo', '[TIME]\nCurrent Time: 06:00 AM, Day 3\n[/TIME]');
        field('map', 'worldProgressionConsolidateEnabled', true); field('map', 'worldProgressionConsolidateInterval', 2);
        const queued = chats.queueWorldTask(request({})), job = state.claimNextJob({ kinds: ['world-progression'] });
        const purposes = [];
        await executeWorldProgressionJob(args(job, provider(input => {
            purposes.push(input.purpose);
            if (input.purpose === 'world-progression') {
                expect(input.messages[1].content).toContain('Tariffs changed, then reversed');
                expect(input.messages[1].content).not.toContain('The tariff rise reverses');
                expect(lore.readEntries(ids)).toHaveLength(2); expect(lore.listHistory(chat.chatId)).toEqual([]);
            }
        })));
        expect(purposes).toEqual(['world-consolidation', 'world-progression']);
        expect(lore.readEntries([ids[1]])).toEqual([]); expect(reports()).toHaveLength(3);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        const output = state.getGenerationRun(queued.runId).jobs[0].output;
        expect(output.consolidation).toMatchObject({ count: 2, survivorId: ids[0] });
        expect(output.created).toHaveLength(1);
        expect(lore.getScopeState(chat.chatId).value.activeWorldKeys).toEqual([output.created[0].id]);
    });

    test('a failed following report cannot leave a successfully prepared consolidation committed', async () => {
        field('tracker', 'currentMemo', '[TIME]\nCurrent Time: 06:00 AM, Day 3\n[/TIME]');
        field('map', 'worldProgressionConsolidateEnabled', true); field('map', 'worldProgressionConsolidateInterval', 2);
        chats.queueWorldTask(request({})); const job = state.claimNextJob({ kinds: ['world-progression'] });
        const before = lore.getBook(book), scope = lore.getScopeState(chat.chatId), scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        await expect(executeWorldProgressionJob(args(job, provider(() => {}, true)))).rejects.toMatchObject({ code: 'WORLD_PROGRESSION_EMPTY' });
        expect(lore.getBook(book)).toEqual(before); expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler); expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test.each(['empty', 'length', 'missing-done', 'protected', 'oversized'])
    ('rejects %s consolidation output without partial mutation', async fault => {
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] });
        const before = lore.getBook(book), scope = lore.getScopeState(chat.chatId);
        const implementation = { async *dispatch() {
            yield { type: 'delta', text: fault === 'empty' ? '' : fault === 'protected' ? '[MAP]forbidden[/MAP]'
                : fault === 'oversized' ? 'é'.repeat(1024 * 1024 + 1) : 'Partial compressed report.' };
            if (fault !== 'missing-done') yield { type: 'done', finishReason: fault === 'length' ? 'length' : 'stop' };
        } };
        await expect(executeWorldProgressionJob(args(job, implementation))).rejects.toMatchObject({ code: `WORLD_CONSOLIDATION_${
            fault === 'empty' ? 'EMPTY' : fault === 'protected' ? 'INVALID_REPORT' : fault === 'oversized' ? 'RESPONSE_TOO_LARGE' : 'INCOMPLETE'}` });
        expect(lore.getBook(book)).toEqual(before); expect(lore.getScopeState(chat.chatId)).toEqual(scope); expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test('bounded undo/redo restores only affected report rows and scope; FTS follows both directions', async () => {
        const before = lore.getBook(book), scopeBefore = lore.getScopeState(chat.chatId).value;
        chats.queueWorldTask(request()); await new GenerationCoordinator(state, { chats, lore, directories,
            provider: provider(), readSecret: () => 'fixture-secret' }).waitForIdle();
        expect(lore.verifySearchIndex()).toBe(true);
        expect(changeLoreHistory(lore, 'undo', chat.chatId)).toMatchObject({ changed: true });
        expect(lore.getBook(book).entries).toEqual(before.entries);
        expect(lore.getScopeState(chat.chatId).value).toEqual(scopeBefore);
        expect(lore.verifySearchIndex()).toBe(true);
        expect(changeLoreHistory(lore, 'redo', chat.chatId)).toMatchObject({ changed: true });
        expect(lore.readEntries([ids[1]])).toEqual([]);
        expect(lore.readEntries([ids[0]])[0].entry.content).toContain('Tariffs changed, then reversed');
        expect(lore.getBook(book).entries[3]).toEqual(before.entries[3]);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test('verified-base and redo recovery restores an acknowledged consolidation and its mutation receipt', async () => {
        await maintainRecoveryBases(chats);
        const input = request(), queued = chats.queueWorldTask(input);
        await new GenerationCoordinator(state, { chats, lore, directories, provider: provider(), readSecret: () => 'fixture-secret' }).waitForIdle();
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable world database');
        recoverUserStateDatabase(directories); open();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueWorldTask(input).runId).toBe(queued.runId);
        expect(lore.readEntries([ids[1]])).toEqual([]);
        expect(lore.readEntries([ids[0]])[0].entry.extensions.rpgWorldProgression.consolidated).toBe(true);
        expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([ids[0]]);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(state.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(lore.verifySearchIndex()).toBe(true);
    });
});
