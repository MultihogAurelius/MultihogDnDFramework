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
import { executeMapEvolutionJob } from '../src/multihog/map-evolution-executor.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
import { WORLD_REPORT_METADATA_KEY } from '../public/scripts/extensions/multihog/world-progression-lib.js';
import { recordEvolutionHistory } from '../src/multihog/evolution-history.js';

describe('durable manual Map Evolution', () => {
    let directories, app, chats, lore, state, chat, profile, siteId;
    const transaction = { operation_id: 'manual-evolution-1', operations: [{ op: 'SET_AREA', area_id: 'square',
        geometry_append: ['A ration notice.'], evidence: 'EVOLVED', cause: 'New restrictions.' }] };
    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        state = new MultihogRepository(directories.root);
    }
    function close() { state?.close(); state = null; chats?.close(); chats = null; lore?.close(); lore = null; app?.close(); app = null; }
    function field(component, key, value, mutationId = crypto.randomUUID()) {
        const scope = component === 'global-config' ? 'global' : 'campaign';
        const scopeId = scope === 'global' ? 'current' : chat.chatId;
        return state.commitComponent({ scope, scopeId, component, mutationId,
            expectedRevision: state.getComponent(scope, scopeId, component).revision,
            operations: [{ type: 'set', path: key, value }] });
    }
    function seed(book, scopeId, label = 'Old Ward') {
        lore.replaceBook(book, { entries: { 0: { uid: 0, comment: label, key: [label], extensions: { rpgCategory: 'LOC' },
            content: `[CORE]\n${label}\n[/CORE]\n[MAP]\n${JSON.stringify({ version: 3, site: label, kind: 'SETTLEMENT',
                areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', geometry: ['Empty square.'], connections: [] }],
                assets: [] })}\n[/MAP]` } } }, { scopeId });
        return lore.catalog({ scopeId }).find(row => row.label === label).id;
    }
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-evolution-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Manual map', mutationId: 'create',
            messages: [{ is_user: false, mes: 'Elsewhere. (Location: Southern road)' }] });
        profile = state.saveGenerationProfile({ name: 'Evolution', provider: 'openai', config: { model: 'frozen-model' },
            secretRefs: { apiKey: 'api_key_openai' }, mutationId: 'profile', expectedRevision: 0 });
        field('tracker', 'currentMemo', '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]');
        field('global-config', 'mapEvolutionEnabled', false);
        siteId = seed('Human readable atlas', chat.chatId);
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function request(options = {}) { return { chatId: chat.chatId, expectedRevision: chat.revision,
        loadToken: chat.loadToken, profileId: profile.id, expectedProfileRevision: profile.revision,
        mutationId: 'manual-map', options: { siteIds: [siteId], ...options } }; }
    function provider(capture = []) { return { async *dispatch(request) {
        capture.push(request); yield { type: 'delta', text: JSON.stringify(transaction) };
    } }; }
    function worker(capture) { return new GenerationCoordinator(state, { chats, lore, directories,
        readSecret: () => 'fixture-secret', provider: provider(capture) }); }
    test.each([100, 2000])('manual Evolution consumes only reached due override %i', async due => {
        field('scheduler', 'mapEvolutionNextDueBySite', { [siteId]: due });
        const queued = chats.queueEvolutionTask(request());
        await worker([]).waitForIdle();
        const result = state.getGenerationRun(queued.runId);
        expect(result.status).toBe('finalized');
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler').value;
        expect(scheduler.mapEvolutionNextDueBySite).toEqual(due <= 1800 ? {} : { [siteId]: due });
        expect(scheduler.mapEvolutionLastFiredBySite[siteId]).toBe('06:00 AM, Day 2');
    });

    test('queues one idempotent target, survives restart and never generates chat text', async () => {
        const input = request({ instruction: 'Add the ration notice.', lookback: 0 });
        const queued = chats.queueEvolutionTask(input);
        expect(chats.queueEvolutionTask(input).runId).toBe(queued.runId);
        expect(state.getGenerationRun(queued.runId).jobs.map(job => job.kind)).toEqual(['map-evolution']);
        expect(() => chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'too-early', userMessage: { is_user: true, mes: 'Next' } }))
            .toThrow(expect.objectContaining({ code: 'TURN_BARRIER_PENDING' }));
        close(); open();
        field('global-config', 'mapEvolutionSystemPrompt', 'Do not use this later prompt.');
        const captures = [];
        await worker(captures).waitForIdle();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(captures).toHaveLength(1);
        expect(captures[0].profile.config.model).toBe('frozen-model');
        expect(captures[0].messages[0].content).toContain('Direct Command agent');
        expect(captures[0].messages[1].content).toContain('Add the ration notice.');
        expect(captures[0].messages[1].content).not.toContain('Elsewhere.');
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(state.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
    });

    test('a map rename preserves ID-owned memory, clocks and interval overrides across restart', async () => {
        chats.queueEvolutionTask(request());
        await worker().waitForIdle();
        const beforeMap = state.getComponent('campaign', chat.chatId, 'map').value;
        const beforeClock = state.getComponent('campaign', chat.chatId, 'scheduler').value.mapEvolutionLastFiredBySite;
        expect(Object.keys(beforeMap.mapEvolutionBacklogBySite)).toEqual([siteId]);
        expect(Object.keys(beforeClock)).toEqual([siteId]);
        field('scheduler', 'mapEvolutionIntervalHoursBySite', { [siteId]: 4 });
        field('map', 'mapEvolutionSelectedSiteIds', [siteId]);
        const row = lore.readEntries([siteId])[0];
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'rename-map', operations: [
            { op: 'patch', id: siteId, label: 'New Ward' },
            { op: 'replace', id: siteId, content: row.entry.content.replaceAll('Old Ward', 'New Ward') },
        ] });
        close(); open();
        const captures = [];
        const queued = chats.queueEvolutionTask({ ...request(), mutationId: 'after-rename' });
        const coordinator = new GenerationCoordinator(state, { chats, lore, directories,
            readSecret: () => 'fixture-secret', provider: { async *dispatch(input) {
                captures.push(input); yield { type: 'delta', text: '{"noop":true}' };
            } } });
        await coordinator.waitForIdle();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(captures[0].messages[1].content).toContain('New Ward');
        expect(captures[0].messages[1].content).toContain('New restrictions.');
        const after = state.getComponent('campaign', chat.chatId, 'map').value;
        expect(Object.keys(after.mapEvolutionBacklogBySite)).toEqual([siteId]);
        expect(after.mapEvolutionBacklogBySite[siteId][0]).toEqual(beforeMap.mapEvolutionBacklogBySite[siteId][0]);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value).toMatchObject({
            mapEvolutionLastFiredBySite: beforeClock, mapEvolutionIntervalHoursBySite: { [siteId]: 4 },
        });
        expect(after.mapEvolutionSelectedSiteIds).toEqual([siteId]);
    });

    test('rejects foreign, duplicate and non-ID targets and stale profile revisions before queuing', () => {
        const foreign = seed('Foreign atlas', 'other-campaign');
        for (const options of [{ siteIds: [foreign] }, { siteIds: ['Old Ward'] }, { siteIds: [siteId, siteId] },
            { periodLabel: 'Spoof time' }, { lookback: -1 }, { advanceMinutes: -1 }, { advanceMinutes: 0.5 },
            { advanceMinutes: 52560001 }]) expect(() => chats.queueEvolutionTask(request(options))).toThrow();
        expect(() => chats.queueEvolutionTask({ ...request(), expectedProfileRevision: 99 }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(state.getJobsStatus({ chatId: chat.chatId }).requiredPending).toBe(0);
    });

    test('simulation freezes its owning scheduler clock policy without prematurely advancing time', () => {
        field('scheduler', 'use24hTime', true);
        const before = state.getComponent('campaign', chat.chatId, 'tracker');
        const queued = chats.queueEvolutionTask(request({ advanceMinutes: 480 }));
        const plan = state.getGenerationRun(queued.runId).promptSnapshot.manualEvolution;
        expect(plan.timeAdvance.timeLabel).toContain('14:00'); expect(plan.timeAdvance.timeLabel).not.toContain('PM');
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(before);
    });

    test('simulation commits time, map and clocks together, never before the provider finishes', async () => {
        const before = state.getComponent('campaign', chat.chatId, 'tracker');
        const queued = chats.queueEvolutionTask(request({ advanceMinutes: 480 }));
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(before);
        const job = state.claimNextJob({ kinds: ['map-evolution'] });
        const captures = [];
        const args = { repository: state, chats, lore, directories, job, readSecret: () => 'fixture-secret',
            provider: { async *dispatch(input) {
                captures.push(input);
                expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(before);
                yield { type: 'delta', text: JSON.stringify(transaction) };
            } } };
        state.testHooks.beforeCommit = () => { throw new Error('atomic simulation fault'); };
        await expect(executeMapEvolutionJob(args)).rejects.toThrow('atomic simulation fault');
        delete state.testHooks.beforeCommit;
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(before);
        expect(lore.readEntries([siteId])[0].entry.content).not.toContain('A ration notice.');
        await executeMapEvolutionJob(args);
        const after = state.getComponent('campaign', chat.chatId, 'tracker');
        expect(after.revision).toBe(before.revision + 1);
        expect(after.value.currentMemo).toContain('02:00 PM');
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.mapEvolutionLastFiredBySite[siteId])
            .toContain('02:00 PM');
        expect(state.getGenerationRun(queued.runId).jobs[0].output.timeLabel).toContain('02:00 PM');
        expect(captures).toHaveLength(2);
    });

    test('simulation rejects a changed tracker without overwriting a hand edit', async () => {
        chats.queueEvolutionTask(request({ advanceMinutes: 480 }));
        // Direct SQL emulates an independent committed writer; normal UI writes are barrier-blocked.
        state.database.prepare(`UPDATE multihog_components SET revision = revision + 1
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`).run(chat.chatId);
        const job = state.claimNextJob({ kinds: ['map-evolution'] });
        await expect(executeMapEvolutionJob({ repository: state, chats, lore, directories, job,
            readSecret: () => 'fixture-secret', provider: provider() })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('06:00 AM');
    });

    test('bounded Evolution undo/redo restores only affected leaves and maps atomically', async () => {
        const priorMemo = state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo;
        const queued = chats.queueEvolutionTask(request({ advanceMinutes: 480 }));
        await worker().waitForIdle();
        const history = state.listEvolutionHistory(chat.chatId);
        expect(history.history).toHaveLength(1);
        expect(state.getGenerationRun(queued.runId).jobs[0].output.evolutionUndoAvailable).toBe(true);
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'unrelated-lore-edit', operations: [
            { op: 'append', id: siteId, content: 'An unrelated annotation.' },
            { op: 'patch', id: siteId, extensions: { custom: { retained: true } } },
        ] });
        field('map', 'mapEvolutionBacklogBySite', {
            ...state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionBacklogBySite,
            'Another.site': [{ summary: 'Keep this unrelated site memory.' }],
        });
        const envelope = (action, mutationId) => {
            const view = state.listEvolutionHistory(chat.chatId);
            return { chatId: chat.chatId, ...view.history[0], expectedRevisions: view.expectedRevisions, action, mutationId };
        };
        const undo = envelope('undo', 'undo-evolution');
        state.testHooks.beforeCommit = () => { throw new Error('undo fault'); };
        expect(() => state.changeEvolutionHistory(undo, lore)).toThrow('undo fault');
        delete state.testHooks.beforeCommit;
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
        expect(state.listEvolutionHistory(chat.chatId).history[0].undone).toBe(false);
        const undone = state.changeEvolutionHistory(undo, lore);
        expect(state.changeEvolutionHistory(undo, lore)).toEqual(undone);
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toBe(priorMemo);
        const entry = lore.readEntries([siteId])[0].entry;
        expect(entry.content).not.toContain('A ration notice.');
        expect(entry.content).toContain('An unrelated annotation.');
        expect(entry.extensions.custom).toEqual({ retained: true });
        expect(state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionBacklogBySite['Another.site'])
            .toEqual([{ summary: 'Keep this unrelated site memory.' }]);
        close(); open();
        expect(state.listEvolutionHistory(chat.chatId).history[0].undone).toBe(true);
        state.changeEvolutionHistory(envelope('redo', 'redo-evolution'), lore);
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('02:00 PM');
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('simulation ticks share one undo group and a new pass discards its redo tail', async () => {
        const historyGroupId = crypto.randomUUID();
        for (let index = 0; index < 2; index++) {
            chats.queueEvolutionTask({ ...request({ advanceMinutes: 480, historyGroupId }), mutationId: `tick-${index}` });
            await worker().waitForIdle();
        }
        let view = state.listEvolutionHistory(chat.chatId);
        expect(view.history).toHaveLength(1);
        expect(view.history[0].id).toBe(historyGroupId);
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('10:00 PM');
        state.changeEvolutionHistory({ chatId: chat.chatId, ...view.history[0], expectedRevisions: view.expectedRevisions,
            action: 'undo', mutationId: 'undo-group' }, lore);
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('06:00 AM');
        expect(lore.readEntries([siteId])[0].entry.content).not.toContain('A ration notice.');
        view = state.listEvolutionHistory(chat.chatId);
        state.changeEvolutionHistory({ chatId: chat.chatId, ...view.history[0], expectedRevisions: view.expectedRevisions,
            action: 'redo', mutationId: 'redo-group' }, lore);
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('10:00 PM');
        view = state.listEvolutionHistory(chat.chatId);
        state.changeEvolutionHistory({ chatId: chat.chatId, ...view.history[0], expectedRevisions: view.expectedRevisions,
            action: 'undo', mutationId: 'undo-group-again' }, lore);
        chats.queueEvolutionTask({ ...request({ advanceMinutes: 60 }), mutationId: 'new-pass-after-undo' });
        await worker().waitForIdle();
        expect(state.listEvolutionHistory(chat.chatId).history).toHaveLength(1);
        expect(state.listEvolutionHistory(chat.chatId).history[0].id).not.toBe(historyGroupId);
    });

    test('retains at most five Evolution passes per campaign', async () => {
        for (let index = 0; index < 7; index++) {
            chats.queueEvolutionTask({ ...request({ advanceMinutes: 60 }), mutationId: `bounded-pass-${index}` });
            await worker().waitForIdle();
        }
        expect(state.listEvolutionHistory(chat.chatId).history).toHaveLength(5);
        expect(state.database.prepare('SELECT sum(raw_bytes + length(compressed_payload)) AS bytes FROM multihog_evolution_history').get().bytes)
            .toBeLessThanOrEqual(16 * 1024 * 1024);
    });

    test('history quota counts inflated data and skips oversized undo payloads', () => {
        const chunk = 'x'.repeat(2 * 1024 * 1024);
        const writes = [{ component: 'tracker', operations: [{ type: 'set', path: 'currentMemo', value: `${chunk}after` }] }];
        const fake = { database: state.database, getComponent: (_scope, _chatId, component) => ({
            value: component === 'campaign-config' ? {} : { currentMemo: `${chunk}after` },
        }) };
        const before = { scopeId: chat.chatId, maps: [], components: [
            { component: 'tracker', path: 'currentMemo', leaf: { present: true, value: `${chunk}before` } },
        ] };
        for (let index = 0; index < 5; index++) recordEvolutionHistory(fake, {
            id: `quota-${index}`, chatId: chat.chatId, writes, before, now: index,
        });
        const quota = state.database.prepare('SELECT count(*) AS count, sum(raw_bytes + length(compressed_payload)) AS bytes FROM multihog_evolution_history').get();
        expect(quota.count).toBeLessThan(5);
        expect(quota.bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
        const huge = { ...before, components: [{ ...before.components[0],
            leaf: { present: true, value: 'x'.repeat(16 * 1024 * 1024) } }] };
        expect(recordEvolutionHistory(fake, { id: 'too-large', chatId: chat.chatId, writes, before: huge, now: 9 })).toBe(false);
        expect(state.listEvolutionHistory(chat.chatId).history.some(row => row.id === 'too-large')).toBe(false);
    });

    test('Evolution undo fails closed for an affected hand edit or corrupted history', async () => {
        chats.queueEvolutionTask(request({ advanceMinutes: 480 })); await worker().waitForIdle();
        const view = state.listEvolutionHistory(chat.chatId);
        const input = { chatId: chat.chatId, ...view.history[0], expectedRevisions: view.expectedRevisions,
            action: 'undo', mutationId: 'conflicting-undo' };
        const original = state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo;
        field('tracker', 'currentMemo', `${original}\nHand edit`);
        input.expectedRevisions = state.listEvolutionHistory(chat.chatId).expectedRevisions;
        expect(() => state.changeEvolutionHistory(input, lore)).toThrow(expect.objectContaining({ code: 'HISTORY_CONFLICT' }));
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
        field('tracker', 'currentMemo', original);
        state.database.prepare('UPDATE multihog_evolution_history SET compressed_payload = ? WHERE id = ?')
            .run(Buffer.from('corrupt history'), input.id);
        input.expectedRevisions = state.listEvolutionHistory(chat.chatId).expectedRevisions;
        expect(() => state.changeEvolutionHistory(input, lore)).toThrow(expect.objectContaining({ code: 'HISTORY_CORRUPT' }));
    });

    test('an intervening lore edit or injected commit fault leaves clocks, maps, undo and job together', async () => {
        const queued = chats.queueEvolutionTask(request());
        const job = state.claimNextJob({ kinds: ['map-evolution'] });
        const before = lore.getBook('Human readable atlas');
        const clock = state.getComponent('campaign', chat.chatId, 'scheduler');
        const args = { repository: state, chats, lore, directories, job, readSecret: () => 'fixture-secret', provider: provider() };
        state.testHooks.beforeCommit = () => { throw new Error('injected map commit'); };
        await expect(executeMapEvolutionJob(args)).rejects.toThrow('injected map commit');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human readable atlas')).toEqual(before);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(clock);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        args.provider = { async *dispatch() {
            lore.commitEntries({ scopeId: chat.chatId, mutationId: 'hand-edit', operations: [{ op: 'append', id: siteId, content: 'User annotation.' }] });
            yield { type: 'delta', text: JSON.stringify(transaction) };
        } };
        await expect(executeMapEvolutionJob(args)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(lore.readEntries([siteId])[0].entry.content).toContain('User annotation.');
        expect(lore.readEntries([siteId])[0].entry.content).not.toContain('A ration notice.');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(clock);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
    });

    test('corrupted-primary recovery restores the acknowledged manual result and effects', async () => {
        await maintainRecoveryBases(chats);
        const queued = chats.queueEvolutionTask(request({ advanceMinutes: 480 }));
        await worker().waitForIdle();
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable manual map database');
        recoverUserStateDatabase(directories); open();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueEvolutionTask(request({ advanceMinutes: 480 })).runId).toBe(queued.runId);
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.mapEvolutionLastFiredBySite[siteId]).toContain('02:00 PM');
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('02:00 PM');
        const history = state.listEvolutionHistory(chat.chatId);
        expect(history.history).toHaveLength(1);
        state.changeEvolutionHistory({ chatId: chat.chatId, ...history.history[0], expectedRevisions: history.expectedRevisions,
            action: 'undo', mutationId: 'recovered-undo' }, lore);
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('06:00 AM');
        expect(lore.readEntries([siteId])[0].entry.content).not.toContain('A ration notice.');
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test('invalid map output receives bounded corrections without committing a partial pass', async () => {
        const queued = chats.queueEvolutionTask(request({ instruction: 'Add a notice.' }));
        let calls = 0;
        await new GenerationCoordinator(state, { chats, lore, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch(input) {
                calls++;
                if (calls === 2) expect(input.messages[1].content).toContain('CORRECTION PASS 1');
                expect(lore.readEntries([siteId])[0].entry.content).not.toContain('A ration notice.');
                yield { type: 'delta', text: calls === 1 ? 'Invalid JSON.' : JSON.stringify(transaction) };
            } } }).waitForIdle();
        expect(calls).toBe(2);
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
    });

    test('the player bubble is enforced by validation, not merely by prompt instructions', async () => {
        const message = chats.getChat(chat.chatId).messages[0];
        const updated = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'enter-square', operations: [{ type: 'message.replace', messageId: message.message_id,
                payload: { ...message, mes: '(Location: Old Ward :: Square)' } }] });
        chat = { ...chat, ...updated };
        chats.queueEvolutionTask(request());
        const job = state.claimNextJob({ kinds: ['map-evolution'] });
        await expect(executeMapEvolutionJob({ repository: state, chats, lore, directories, job,
            readSecret: () => 'fixture-secret', provider: provider() })).rejects.toMatchObject({ code: 'PLAYER_BUBBLE_FROZEN' });
        expect(lore.readEntries([siteId])[0].entry.content).not.toContain('A ration notice.');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.mapEvolutionLastFiredBySite).toBeUndefined();
    });

    test('scoped report outcomes, causal memory and compression commit with the map', async () => {
        field('global-config', 'mapEvolutionCompressThreshold', 500);
        const openThread = { id: 'open:1', at: 'Day 1, 08:00', status: 'open', op: 'SET_ASSET',
            subjectId: 'gate', cause: 'The gate is still barred.' };
        field('map', 'mapEvolutionThreadsBySite', { [siteId]: [openThread, ...Array.from({ length: 12 }, (_, index) => ({
            id: `closed:${index}`, at: 'Day 1, 09:00', status: 'resolved', op: 'MOVE_ASSET', subjectId: `patrol-${index}`,
            cause: 'The patrol returned to its usual route. '.repeat(100),
        }))] });
        lore.replaceBook('Pressure records', { entries: { 0: { uid: 0, comment: 'Rationing', key: [],
            content: '## Old Ward\nNew rationing pressure.', extensions: { rpgCategory: 'WORLD', [WORLD_REPORT_METADATA_KEY]: {
                reportId: 'world-pressure-1', periodLabel: 'Day 2', selectedLocations: ['Old Ward'],
            } } } } }, { scopeId: chat.chatId });
        const queued = chats.queueEvolutionTask(request());
        const purposes = [];
        await new GenerationCoordinator(state, { chats, lore, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch(input) {
                purposes.push(input.purpose);
                const compress = input.purpose === 'map-evolution-compress';
                if (!compress) {
                    expect(input.messages[1].content).toContain('New rationing pressure.');
                    expect(input.messages[1].content).toContain('The gate is still barred.');
                } else expect(input.messages[1].content).toContain('OPEN THREADS — keep these verbatim');
                yield { type: 'delta', text: JSON.stringify(compress ? { digests: [{ at: 'Day 1', summary: 'Patrols settled.' }] }
                    : { ...transaction, report_outcomes: [{ report_id: 'world-pressure-1', status: 'materialized' }] }) };
            } } }).waitForIdle();
        expect(purposes).toEqual(['map-evolution', 'map-evolution-compress']);
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        const memory = state.getComponent('campaign', chat.chatId, 'map').value;
        expect(memory.mapEvolutionThreadsBySite[siteId]).toEqual(expect.arrayContaining([
            expect.objectContaining(openThread), expect.objectContaining({ compressed: true, summary: 'Patrols settled.' }),
        ]));
        expect(memory.mapEvolutionWorldReportApplications[siteId]['world-pressure-1'].status).toBe('materialized');
        expect(lore.readEntries([siteId])[0].entry.content).toContain('A ration notice.');
    });
});
