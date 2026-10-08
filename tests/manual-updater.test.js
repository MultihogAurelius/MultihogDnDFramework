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
import { executeMapUpdaterJob } from '../src/multihog/map-updater-executor.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('durable manual Map Updater', () => {
    let directories, app, chats, lore, state, chat, profile, siteId;
    const transaction = { operation_id: 'manual-updater-1', operations: [{ op: 'SET_AREA', area_id: 'square',
        geometry_append: ['A posted notice.'], evidence: 'CONFIRMED', cause: 'The user requested a notice.' }] };
    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        state = new MultihogRepository(directories.root);
    }
    function close() { state?.close(); state = null; chats?.close(); chats = null; lore?.close(); lore = null; app?.close(); app = null; }
    function field(component, key, value) {
        const scope = component === 'global-config' ? 'global' : 'campaign';
        const scopeId = scope === 'global' ? 'current' : chat.chatId;
        state.commitComponent({ scope, scopeId, component, mutationId: crypto.randomUUID(),
            expectedRevision: state.getComponent(scope, scopeId, component).revision, operations: [{ type: 'set', path: key, value }] });
    }
    function seed(book, scopeId, label = 'Old Ward') {
        lore.replaceBook(book, { entries: { 0: { uid: 0, comment: label, key: [label], extensions: { rpgCategory: 'LOC' },
            content: `[CORE]\n${label}\n[/CORE]\n[MAP]\n${JSON.stringify({ version: 3, site: label, kind: 'SETTLEMENT',
                areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', geometry: ['Empty square.'], connections: [] }],
                assets: [] })}\n[/MAP]` } } }, { scopeId });
        return lore.catalog({ scopeId }).find(row => row.book === book).id;
    }
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-updater-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Manual map', mutationId: 'create',
            messages: [{ is_user: false, mes: 'Elsewhere. (Location: Southern road)' }] });
        profile = state.saveGenerationProfile({ name: 'Updater', provider: 'openai', config: { model: 'frozen-model' },
            secretRefs: { apiKey: 'api_key_openai' }, mutationId: 'profile', expectedRevision: 0 });
        field('tracker', 'currentMemo', '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]');
        field('global-config', 'mapUpdaterEnabled', false);
        siteId = seed('Human readable atlas', chat.chatId);
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function request(options = {}) { return { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        profileId: profile.id, expectedProfileRevision: profile.revision, mutationId: 'manual-updater', options: { siteId, ...options } }; }
    function provider(capture = []) { return { async *dispatch(input) {
        capture.push(input); yield { type: 'delta', text: JSON.stringify(transaction) };
    } }; }
    function worker(capture) { return new GenerationCoordinator(state, { chats, lore, directories,
        readSecret: () => 'fixture-secret', provider: provider(capture) }); }
    function args(job, implementation = provider()) { return { repository: state, chats, lore, directories, job,
        readSecret: () => 'fixture-secret', provider: implementation }; }

    test('queues idempotently, survives restart, uses frozen configuration and never generates chat text', async () => {
        field('global-config', 'mapUpdaterSystemPrompt', 'The queued custom updater prompt.');
        const input = request({ lookback: 0 });
        const queued = chats.queueUpdaterTask(input);
        expect(chats.queueUpdaterTask(input).runId).toBe(queued.runId);
        expect(state.getGenerationRun(queued.runId).jobs.map(job => job.kind)).toEqual(['map-updater']);
        expect(() => chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'too-early', userMessage: { is_user: true, mes: 'Next' } }))
            .toThrow(expect.objectContaining({ code: 'TURN_BARRIER_PENDING' }));
        close(); open();
        field('global-config', 'mapUpdaterSystemPrompt', 'Do not use this later prompt.');
        const capture = [];
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const map = state.getComponent('campaign', chat.chatId, 'map');
        await worker(capture).waitForIdle();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(capture).toHaveLength(1);
        expect(capture[0].profile.config.model).toBe('frozen-model');
        expect(capture[0].messages[0].content).toBe('The queued custom updater prompt.');
        expect(capture[0].messages[1].content).toContain('INSPECTOR TARGET SITE');
        expect(capture[0].messages[1].content).not.toContain('Elsewhere.');
        expect(capture[0].messages[1].content).not.toContain('SETTLEMENT BUILDING NOT ON MAP');
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A posted notice.');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        const afterMap = state.getComponent('campaign', chat.chatId, 'map');
        expect(afterMap.value.mapEvolutionThreadsBySite[siteId]).toHaveLength(1);
        expect(afterMap.value.mapEvolutionThreadsBySite[siteId][0].cause).toContain('requested a notice');
        const { mapEvolutionThreadsBySite, ...otherFields } = afterMap.value;
        expect(otherFields).toEqual(map.value);
    });

    test('direct corrections retain their explicit scope and compact direct system prompt', async () => {
        const queued = chats.queueUpdaterTask(request({ instruction: 'Add only a notice.', lookback: 0 }));
        let calls = 0;
        await new GenerationCoordinator(state, { chats, lore, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch(input) {
                calls++;
                expect(input.messages[0].content).toContain('Direct Command agent');
                expect(input.messages[1].content).toContain('Add only a notice.');
                expect(input.messages[1].content).not.toContain('FIRST-ENTRY BUILDING POPULATION');
                if (calls === 2) expect(input.messages[1].content).toContain('DIRECT COMMAND CORRECTION PASS 1');
                yield { type: 'delta', text: calls === 1 ? 'Invalid JSON.' : JSON.stringify(transaction) };
            } } }).waitForIdle();
        expect(calls).toBe(2);
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
    });

    test('footer selection is resolved to an ID at queue time and survives map rename', async () => {
        const message = chats.getChat(chat.chatId).messages[0];
        chat = { ...chat, ...chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'enter-square', operations: [{ type: 'message.replace', messageId: message.message_id,
                payload: { ...message, mes: '(Location: Old Ward :: Square)' } }] }) };
        const queued = chats.queueUpdaterTask(request({ siteId: null }));
        expect(state.getGenerationRun(queued.runId).promptSnapshot.manualUpdater.siteId).toBe(siteId);
        const row = lore.readEntries([siteId])[0];
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'rename-map', operations: [
            { op: 'patch', id: siteId, label: 'New Ward' },
            { op: 'replace', id: siteId, content: row.entry.content.replaceAll('Old Ward', 'New Ward') },
        ] });
        const capture = [];
        await worker(capture).waitForIdle();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(capture[0].messages[1].content).toContain('Exact site root: New Ward');
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A posted notice.');
    });

    test('foreign, missing, non-ID, oversized and stale-profile requests create no jobs', () => {
        const foreign = seed('Foreign atlas', 'other-campaign');
        for (const options of [{ siteId: foreign }, { siteId: 'LOC:999999' }, { siteId: 'Old Ward' },
            { siteId: null }, { instruction: 'x'.repeat(65537) }, { lookback: -1 }, { lookback: 101 },
            { prompt: 'Untrusted browser prompt' }, { messages: [] }]) expect(() => chats.queueUpdaterTask(request(options))).toThrow();
        expect(() => chats.queueUpdaterTask({ ...request(), expectedProfileRevision: 99 }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(state.getJobsStatus({ chatId: chat.chatId }).requiredPending).toBe(0);
    });

    test('ambiguous footer targets fail closed but explicit compact IDs remain unambiguous', async () => {
        seed('Duplicate root', chat.chatId);
        const message = chats.getChat(chat.chatId).messages[0];
        chat = { ...chat, ...chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'enter-ambiguous', operations: [{ type: 'message.replace', messageId: message.message_id,
                payload: { ...message, mes: '(Location: Old Ward)' } }] }) };
        expect(() => chats.queueUpdaterTask(request({ siteId: null }))).toThrow(expect.objectContaining({ code: 'MAP_SITE_AMBIGUOUS' }));
        const queued = chats.queueUpdaterTask(request());
        await worker().waitForIdle();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A posted notice.');
    });

    test('failure before commit rolls back lore, history, effects and acknowledgement, and retry succeeds once', async () => {
        const queued = chats.queueUpdaterTask(request());
        const job = state.claimNextJob({ kinds: ['map-updater'] });
        const before = lore.getBook('Human readable atlas');
        state.testHooks.beforeCommit = () => { throw new Error('injected updater commit'); };
        await expect(executeMapUpdaterJob(args(job))).rejects.toThrow('injected updater commit');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human readable atlas')).toEqual(before);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
        await executeMapUpdaterJob(args(job));
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });

    test('an intervening hand edit rejects stale output and never stamps automatic watermarks', async () => {
        chats.queueUpdaterTask(request());
        const job = state.claimNextJob({ kinds: ['map-updater'] });
        await expect(executeMapUpdaterJob(args(job, { async *dispatch() {
            lore.commitEntries({ scopeId: chat.chatId, mutationId: 'hand-edit', operations: [{ op: 'append', id: siteId, content: 'Keep this note.' }] });
            yield { type: 'delta', text: JSON.stringify(transaction) };
        } }))).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(lore.readEntries([siteId])[0].entry.content).toContain('Keep this note.');
        expect(lore.readEntries([siteId])[0].entry.content).not.toContain('A posted notice.');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').revision).toBe(0);
    });

    test('corrupted-primary recovery restores an acknowledged manual map and receipt', async () => {
        await maintainRecoveryBases(chats);
        const queued = chats.queueUpdaterTask(request({ instruction: 'Add the notice.' }));
        await worker().waitForIdle();
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable updater database');
        recoverUserStateDatabase(directories); open();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueUpdaterTask(request({ instruction: 'Add the notice.' })).runId).toBe(queued.runId);
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A posted notice.');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
});
