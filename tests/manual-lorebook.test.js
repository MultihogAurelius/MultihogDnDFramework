import { changeLoreHistory } from './lore-history-intent.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

    function sceneProvider(content, inspect = () => {}) { return { async *dispatch(input) {
        inspect(input);
        yield { type: 'delta', text: content };
        yield { type: 'done', finishReason: 'stop' };
    } }; }
    const sceneJson = JSON.stringify({ id: 'Market alliance', desc: 'Sera joins the expedition.',
        content: 'Sera agreed to guide the party through the northern gate.', keys: ['Sera', 'Market alliance'] });

    test('scene archive freezes committed messages, survives restart and creates/activates one scoped entry atomically', async () => {
        field('scheduler', 'routerLastRunChatLength', 2);
        lore.replaceBook('World Chronicle', { entries: {} }, { scopeId: 'unrelated-scope' });
        const scopeBefore = lore.getScopeState(chat.chatId);
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const input = request({ mode: 'scene', instruction: 'Focus on the alliance.' });
        const queued = chats.queueLorebookTask(input);
        const plan = state.getGenerationRun(queued.runId).promptSnapshot.manualLorebook;
        expect(plan.destination.name).toBe('World Chronicle (2)');
        expect(plan.messageIds).toHaveLength(4);
        expect(plan.narrative).toContain('Recent answer.');
        chat.messages = [];
        close(); open();
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const result = await executeLorebookAgentJob({ repository: state, chats, lore, job, directories,
            readSecret: () => 'fixture-secret', provider: sceneProvider(sceneJson, input => {
                expect(input.messages[1].content).toContain(plan.narrative);
                expect(input.messages[1].content).toContain('Focus on the alliance.');
                expect(input.tools).toEqual([]);
            }) });
        expect(result.status).toBe('finalized');
        expect(result.jobs[0].output).toMatchObject({ sceneArchived: true, undoAvailable: true, created: [{ id: expect.stringMatching(/^EVENT:/) }] });
        const created = result.jobs[0].output.created[0].id;
        expect(lore.readEntries([created])[0].entry.comment).toBe('Market alliance');
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toContain(created);
        expect(lore.getScopeState(chat.chatId).revision).toBe(scopeBefore.revision + 1);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(4);
        expect(chats.queueLorebookTask(input).runId).toBe(queued.runId);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(2);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        changeLoreHistory(lore, 'undo', chat.chatId);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys || []).not.toContain(created);
        changeLoreHistory(lore, 'redo', chat.chatId);
        expect(lore.readEntries([created])[0].entry.content).toContain('northern gate');
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toContain(created);
    });

    test('scene completion failure rolls back entry, activation, history and acknowledgement together', async () => {
        const queued = chats.queueLorebookTask(request({ mode: 'scene' }));
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const before = lore.getScopeState(chat.chatId);
        const args = { repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret', provider: sceneProvider(sceneJson) };
        state.testHooks.beforeCommit = () => { throw new Error('Scene atomic failure'); };
        await expect(executeLorebookAgentJob(args)).rejects.toThrow('Scene atomic failure');
        delete state.testHooks.beforeCommit;
        expect(lore.getScopeState(chat.chatId)).toEqual(before);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
        await executeLorebookAgentJob(args);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(2);
    });

    test.each(['not JSON', JSON.stringify({ id: 'Scene', desc: 'x', content: '[MAP]false map[/MAP]', keys: ['x'] }),
        JSON.stringify({ id: 'Scene', desc: 'x', content: 'Summary', keys: [], activate: [id] })])('invalid scene output cannot change lore: %s', async content => {
        chats.queueLorebookTask(request({ mode: 'scene' }));
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, directories,
            readSecret: () => 'fixture-secret', provider: sceneProvider(content) })).rejects.toMatchObject({ code: 'SCENE_ARCHIVE_INVALID_OUTPUT' });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
    });

    test('scene intent rejects browser transcripts and configurable lookback', () => {
        expect(() => chats.queueLorebookTask(request({ mode: 'scene', narrative: 'Forged story' }))).toThrow('Invalid manual');
        expect(() => chats.queueLorebookTask(request({ mode: 'scene', lookback: 1 }))).toThrow('Invalid manual');
    });

    test('scene window contains exactly five committed non-system messages, and empty chats cannot queue it', () => {
        chat = chats.createChat({ kind: 'character', ownerKey: 'window', name: 'Scene window', mutationId: 'window-chat',
            messages: [...Array.from({ length: 8 }, (_, index) => ({ is_user: index % 2 === 0, mes: `Scene message ${index}.` })),
                { is_system: true, mes: 'Hidden system record.' }] });
        const queued = chats.queueLorebookTask(request({ mode: 'scene' }));
        const plan = state.getGenerationRun(queued.runId).promptSnapshot.manualLorebook;
        expect(plan.messageIds).toHaveLength(5);
        expect(plan.narrative).toContain('Scene message 3.');
        expect(plan.narrative).not.toContain('Scene message 2.');
        expect(plan.narrative).not.toContain('Hidden system record.');
        chat = chats.createChat({ kind: 'character', ownerKey: 'empty', name: 'Empty scene', mutationId: 'empty-chat', messages: [] });
        expect(() => chats.queueLorebookTask({ ...request({ mode: 'scene' }), mutationId: 'empty-scene' })).toThrow('no committed narrative');
    });

    test('truncated scene response is never committed', async () => {
        chats.queueLorebookTask(request({ mode: 'scene' }));
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch() { yield { type: 'delta', text: sceneJson }; yield { type: 'done', finishReason: 'length' }; } } }))
            .rejects.toMatchObject({ code: 'UTILITY_OUTPUT_INCOMPLETE' });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });

    test('concurrent scope edits prevent scene creation without overwriting the edit', async () => {
        chats.queueLorebookTask(request({ mode: 'scene' }));
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: sceneProvider(sceneJson, () => {
                const scope = lore.getScopeState(chat.chatId);
                lore.saveScopeState({ scopeId: chat.chatId, mutationId: 'concurrent-scene-scope', expectedRevision: scope.revision,
                    state: { ...scope.value, pinnedRouterKeys: [id] } });
            }) })).rejects.toMatchObject({ code: 'LORE_SCOPE_CONFLICT' });
        expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([id]);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
    });

    test('a shared scene archive book is rejected before provider dispatch', () => {
        lore.replaceBook('Archive', { extensions: { multihog: { sceneArchive: true } }, entries: {} }, { scopeId: chat.chatId });
        lore.replaceBook('Archive', { extensions: { multihog: { sceneArchive: true } }, entries: {} }, { scopeId: 'other-scope' });
        expect(() => chats.queueLorebookTask(request({ mode: 'scene' }))).toThrow('ambiguous or shared');
    });
    function worker(captures = []) { return new GenerationCoordinator(state, { chats, lore, directories,
        readSecret: () => 'fixture-secret', provider: { async *dispatch(input) {
            captures.push(input);
            yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ update: [{ id, content: 'A trusted ally.' }] }) };
        } } }); }

    function seedCore() {
        field('tracker', 'playerCharacter', { name: 'Player card name is not its identity', bio: 'Species: Human\nBody : Old look\nWorn Equipment: Old coat\nPersonality: Resolute',
            customUnknown: { keep: true } });
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'core-fixture', operations: [
            { op: 'setFields', id, fields: { Species: 'Human', Body: 'Old look', 'Worn Equipment': 'Old coat', Personality: 'Reserved', 'Combat Profile': 'Old stats' } },
            { op: 'replace', id, content: 'Old story.' },
        ] });
    }

    function coreProvider(action, before = () => {}) { return { async *dispatch() {
        before(); yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify(action) };
    } }; }

    function cleanupProvider(action, inspectIds = [id]) {
        let round = 0;
        return { async *dispatch(input) {
            expect(input.messages[0].content).toContain('## CLEANUP-ONLY PASS');
            expect(Object.keys(input.tools.find(tool => tool.function.name === 'commit').function.parameters.properties))
                .toEqual(['rewrite', 'consolidate']);
            if (round++ === 0) {
                for (const entryId of inspectIds) yield { type: 'tool_call', id: `read-${entryId}`, name: 'read_entry', arguments: JSON.stringify({ id: entryId }) };
            } else yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify(action) };
        } };
    }

    async function executeCleanup(action, { inspectIds = [id], options = { entryIds: [id] } } = {}) {
        const queued = chats.queueLorebookTask(request({ mode: 'cleanup', ...options }));
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const result = await executeLorebookAgentJob({ repository: state, chats, lore, job, directories,
            readSecret: () => 'fixture-secret', provider: cleanupProvider(action, inspectIds) });
        return { queued, result };
    }

    test('cleanup freezes selected IDs and revisions, preserves CORE/MAP and does not advance the narrative watermark', async () => {
        seedCore();
        field('scheduler', 'routerLastRunChatLength', 2);
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const tracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const historyCount = lore.listHistory(chat.chatId).length;
        const { queued, result } = await executeCleanup({ rewrite: [{ id, content: 'Compressed narrative.' }] });
        const plan = state.getGenerationRun(queued.runId).promptSnapshot.manualLorebook;
        expect(plan.candidates).toEqual([{ id, revision: expect.any(Number) }]);
        expect(plan.narrative).toBe('');
        expect(JSON.stringify(plan)).not.toContain('Old story.');
        const read = lore.readEntries([id])[0];
        expect(read.renderedCore).toContain('Species: Human');
        expect(read.entry.content).toContain('Compressed narrative.');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
        expect(result.jobs[0].output.affectedIds).toEqual([id]);
        expect(lore.listHistory(chat.chatId)).toHaveLength(historyCount + 1);
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
    });

    test('cleanup rejects a target changed after queueing before contacting the provider', async () => {
        chats.queueLorebookTask(request({ mode: 'cleanup', entryIds: [id] }));
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'edit-after-cleanup-queue', operations: [{ op: 'append', id, content: 'New fact.' }] });
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        let contacted = false;
        await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch() { contacted = true; yield { type: 'delta', text: 'Wrong' }; } } }))
            .rejects.toMatchObject({ code: 'LORE_SCOPE_CONFLICT' });
        expect(contacted).toBe(false);
    });

    test('cleanup with no entries above the configured threshold succeeds without a provider call or component write', async () => {
        field('global-config', 'routerCleanupUseThreshold', true);
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const queued = chats.queueLorebookTask(request({ mode: 'cleanup' }));
        expect(state.getGenerationRun(queued.runId).promptSnapshot.manualLorebook.candidates).toEqual([]);
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const result = await executeLorebookAgentJob({ repository: state, chats, lore, job, directories,
            readSecret: () => 'fixture-secret', provider: { async *dispatch() { throw new Error('Should not dispatch'); } } });
        expect(result.jobs[0].output.skipped).toBe('no_cleanup_candidates');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test.each(['record', 'update', 'appearance', 'activate', 'deactivate', 'rename', 'core', 'rel', 'delete_ids'])
    ('cleanup rejects forbidden %s even when the provider bypasses its tool schema', async verb => {
        const original = lore.getBook('Human readable people');
        await expect(executeCleanup({ [verb]: [] })).rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(lore.getBook('Human readable people')).toEqual(original);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test('cleanup never guesses foreign or protected world targets', () => {
        expect(() => chats.queueLorebookTask(request({ mode: 'cleanup', entryIds: ['NPC:99999'] })))
            .toThrow(expect.objectContaining({ code: 'LORE_SCOPE_CONFLICT' }));
        lore.replaceBook('Unrevealed premises', { entries: { 0: { uid: 0, content: 'Secret seed.', extensions: { rpgCategory: 'LOC', rpgSkeleton: true } } } }, { scopeId: chat.chatId });
        const seedId = lore.catalog({ scopeId: chat.chatId }).find(row => row.book === 'Unrevealed premises').id;
        expect(() => chats.queueLorebookTask(request({ mode: 'cleanup', entryIds: [seedId] })))
            .toThrow(expect.objectContaining({ code: 'LORE_SCOPE_CONFLICT' }));
    });

    test('cleanup protects tagged reports but accepts ordinary WORLD canon in a misleadingly named book', () => {
        lore.replaceBook('Ordinary_Skeleton', { entries: {
            0: { uid: 0, comment: 'Cosmology', content: 'Ordinary canon.', extensions: { rpgCategory: 'WORLD' } },
            1: { uid: 1, comment: 'History', content: 'Report.', extensions: { rpgCategory: 'EVENT', rpgWorldProgression: {} } },
        } }, { scopeId: chat.chatId });
        const rows = lore.catalog({ scopeId: chat.chatId });
        const ordinary = rows.find(row => row.label === 'Cosmology').id;
        const report = rows.find(row => row.label === 'History').id;
        expect(() => chats.queueLorebookTask(request({ mode: 'cleanup', entryIds: [report] })))
            .toThrow(expect.objectContaining({ code: 'LORE_SCOPE_CONFLICT' }));
        const queued = chats.queueLorebookTask(request({ mode: 'cleanup', entryIds: [ordinary] }));
        expect(state.getGenerationRun(queued.runId).promptSnapshot.manualLorebook.candidates)
            .toEqual([{ id: ordinary, revision: expect.any(Number) }]);
    });

    test('cleanup failure before the atomic commit leaves lore, history and scheduler untouched', async () => {
        const original = lore.getBook('Human readable people');
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const queued = chats.queueLorebookTask(request({ mode: 'cleanup', entryIds: [id] }));
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const args = { repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret' };
        state.testHooks.beforeCommit = () => { throw new Error('Cleanup atomic failure'); };
        await expect(executeLorebookAgentJob({ ...args, provider: cleanupProvider({ rewrite: [{ id, content: 'Concise.' }] }) }))
            .rejects.toThrow('Cleanup atomic failure');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human readable people')).toEqual(original);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        await executeLorebookAgentJob({ ...args, provider: cleanupProvider({ rewrite: [{ id, content: 'Concise.' }] }) });
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });

    test('cleanup consolidation, scope references and undo data survive restart and corrupted-primary recovery together', async () => {
        const created = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'duplicate-fixture', operations: [{ op: 'create',
            book: 'Human readable people', category: 'NPC', label: 'Sera duplicate', keys: ['Captain Venn'], content: 'Captain of the watch.' }] });
        const duplicate = created.created[0].id;
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'activate-duplicates', operations: [],
            scopeState: { ...lore.getScopeState(chat.chatId).value, activeRouterKeys: [id, duplicate],
                keywordActivatedKeys: [duplicate], pinnedRouterKeys: [duplicate] } });
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        await maintainRecoveryBases(chats);
        const input = request({ mode: 'cleanup', entryIds: [id, duplicate] });
        const queued = chats.queueLorebookTask(input);
        close(); open();
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        await executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: cleanupProvider({ consolidate: [{ survivor: id, targets: [duplicate], content: 'Sera Venn captains the watch.' }] }, [id, duplicate]) });
        const expected = lore.readEntries([id])[0];
        const scope = lore.getScopeState(chat.chatId);
        expect(lore.readEntries([duplicate])).toEqual([]);
        expect(scope.value.activeRouterKeys).toEqual([id]);
        expect(scope.value.keywordActivatedKeys).toEqual([]);
        expect(scope.value.pinnedRouterKeys).toEqual([]);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable cleanup database');
        recoverUserStateDatabase(directories); open();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueLorebookTask(input).runId).toBe(queued.runId);
        expect(lore.readEntries([id])[0]).toEqual(expected);
        expect(lore.readEntries([duplicate])).toEqual([]);
        expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        changeLoreHistory(lore, 'undo', chat.chatId);
        expect(lore.verifySearchIndex()).toBe(true);
        expect(lore.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(lore.readEntries([duplicate])).toHaveLength(1);
        expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([duplicate]);
        changeLoreHistory(lore, 'redo', chat.chatId);
        expect(lore.verifySearchIndex()).toBe(true);
        expect(lore.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(lore.readEntries([duplicate])).toEqual([]);
        // Independently inspect the installed bytes, not a different repository's cached FTS handle.
        const verification = new DatabaseSync(path.join(directories.root, 'user-state.sqlite3'), { readOnly: true });
        try {
            expect(verification.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
            expect(verification.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        } finally { verification.close(); }
        expect(lore.verifySearchIndex()).toBe(true);
    });

    async function executeManualAction(action, before) {
        const queued = chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const args = { repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: coreProvider(action, before) };
        const result = await executeLorebookAgentJob(args);
        return { queued, result };
    }

    test('commits NPC fields and locations under both existing and newly recorded parent locations', async () => {
        const alreadySaved = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'village', operations: [
            { op: 'create', book: 'Locations', category: 'LOC', label: 'Greyhollow', content: 'A village.' },
        ] });
        const root = alreadySaved.created[0].id;
        const { result } = await executeManualAction({ record: [
            { category: 'NPC', label: 'Elder Cothrun', fields: { Species: 'Human', Body: 'Pale eyes.' } },
            { category: 'LOC', label: 'Greyhollow :: Fen Gate', parentId: root, fields: { Overview: 'A causeway.' } },
            { category: 'LOC', label: 'Toll cairn', parentId: '$record:1', fields: { Overview: 'A pile of stones.' } },
        ] });
        const [npc, gate, cairn] = result.jobs[0].output.created.map(entry => entry.id);
        expect(result.jobs[0]).toMatchObject({ status: 'succeeded', attempts: 1 });
        expect(chats.readNpcEditorEntry({ ...request(), entryId: npc }).entry).toMatchObject({
            label: 'Elder Cothrun', content: '', fields: [{ key: 'Species', value: 'Human' }, { key: 'Body', value: 'Pale eyes.' }],
        });
        expect(lore.readEntries([gate, cairn])).toMatchObject([
            { parentId: root, path: 'Greyhollow :: Fen Gate' },
            { parentId: gate, path: 'Greyhollow :: Fen Gate :: Toll cairn' },
        ]);
    });

    test('a category book name already used by another campaign gets a separate destination', async () => {
        field('campaign-config', 'routerCampaignPrefix', 'Harbor');
        const foreignScope = 'other-campaign';
        lore.replaceBook('Harbor_Locations', { entries: {} }, { scopeId: foreignScope });
        const before = lore.getBook('Harbor_Locations');

        const { result } = await executeManualAction({ record: [{ category: 'LOC', label: 'Larch Pier', content: 'A working dock.' }] });

        expect(result.status).toBe('finalized');
        expect(lore.getBook('Harbor_Locations')).toEqual(before);
        expect(lore.listScopeBooks(foreignScope)).toEqual(['Harbor_Locations']);
        expect(lore.catalog({ scopeId: chat.chatId })).toContainEqual(expect.objectContaining({ book: 'Harbor_Locations (2)', category: 'LOC' }));
    });

    function auditStory() {
        field('global-config', 'routerSystemPromptTemplate', 'Audit committed history.');
        field('global-config', 'routerAgentSharedContextTemplate', 'Preserve all lore facts.');
        field('global-config', 'fullAuditMaxTokens', 8000);
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'audit-story', operations: Array.from({ length: 4 }, (_, index) => ({ type: 'message.append',
                payload: { is_user: index % 2 === 0, mes: `Chronology ${index}: ${'river archive fact '.repeat(1000)}` } })) });
        chat = { ...chat, revision: seeded.revision, loadToken: seeded.loadToken };
    }

    test('full audit queues immutable chronological chunks and advances the watermark only after the final acknowledged chunk', async () => {
        auditStory();
        field('scheduler', 'routerLastRunChatLength', 2);
        const queued = chats.queueLorebookTask(request({ mode: 'audit' }));
        const frozen = state.getGenerationRun(queued.runId);
        const plan = frozen.promptSnapshot.manualLorebook;
        const orderedJobs = [...frozen.jobs].sort((a, b) => a.payload.manualChunk - b.payload.manualChunk);
        expect(queued.chunks).toBeGreaterThan(1);
        expect(frozen.jobs).toHaveLength(plan.chunks.length);
        expect(plan.chunks.flatMap(chunk => chunk.messageIds)).toEqual(chats.getChat(chat.chatId).messages.map(message => message.message_id));
        for (let index = 0; index < orderedJobs.length; index++) {
            expect(orderedJobs[index].dependencies).toEqual(index ? [orderedJobs[index - 1].id] : []);
        }
        field('global-config', 'routerSystemPromptTemplate', 'Later prompt must not replace the audit.');
        close(); open();
        for (let index = 0; index < plan.chunks.length; index++) {
            const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
            expect(job.payload.manualChunk).toBe(index);
            expect(state.claimNextJob({ kinds: ['lorebook-agent'] })).toBeNull();
            await executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
                provider: { async *dispatch(input) {
                    expect(input.messages[0].content).toContain('FULL AUDIT: Reconstruct lore');
                    expect(input.messages[0].content).not.toContain('Later prompt must not');
                    expect(input.messages[1].content).toContain(plan.chunks[index].narrative);
                    if (index) expect(input.messages[1].content).toContain(`Audited chunk ${index - 1}.`);
                    yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ update: [{ id, content: `Audited chunk ${index}.` }], activate: [id] }) };
                } } });
            expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.routerLastRunChatLength)
                .toBe(index === plan.chunks.length - 1 ? plan.messageCount : 2);
        }
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueLorebookTask(request({ mode: 'audit' })).runId).toBe(queued.runId);
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(8);
    });

    test('an audit chunk failure rolls back only that chunk; its retry cannot repeat preceding acknowledged work', async () => {
        auditStory();
        const queued = chats.queueLorebookTask(request({ mode: 'audit' }));
        const first = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const args = { repository: state, chats, lore, directories, readSecret: () => 'fixture-secret' };
        await executeLorebookAgentJob({ ...args, job: first, provider: coreProvider({ update: [{ id, content: 'First audit chunk.' }] }) });
        const second = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const before = lore.readEntries([id])[0];
        state.testHooks.beforeCommit = () => { throw new Error('Second audit failure'); };
        await expect(executeLorebookAgentJob({ ...args, job: second, provider: coreProvider({ update: [{ id, content: 'Second audit chunk.' }] }) }))
            .rejects.toThrow('Second audit failure');
        delete state.testHooks.beforeCommit;
        expect(lore.readEntries([id])[0]).toEqual(before);
        expect(state.getGenerationRun(queued.runId).jobs.find(job => job.id === first.id).status).toBe('succeeded');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.routerLastRunChatLength).toBeUndefined();
        await executeLorebookAgentJob({ ...args, job: second, provider: coreProvider({ update: [{ id, content: 'Second audit chunk.' }] }) });
        expect(lore.readEntries([id])[0].entry.content.match(/First audit chunk\./g)).toHaveLength(1);
        expect(lore.readEntries([id])[0].entry.content.match(/Second audit chunk\./g)).toHaveLength(1);
    });

    test('an oversized audit message fails queueing rather than silently truncating or creating partial jobs', () => {
        field('global-config', 'routerSystemPromptTemplate', 'Audit.');
        field('global-config', 'routerAgentSharedContextTemplate', 'Audit.');
        field('global-config', 'fullAuditMaxTokens', 8000);
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'oversized-story', operations: [{ type: 'message.append', payload: { is_user: true, mes: 'fact '.repeat(10000) } }] });
        chat = { ...chat, revision: seeded.revision, loadToken: seeded.loadToken };
        expect(() => chats.queueLorebookTask(request({ mode: 'audit' }))).toThrow(expect.objectContaining({ code: 'AGENT_PLAN_TOO_LARGE' }));
        expect(state.getActiveGenerationRun(chat.chatId)).toBeNull();
    });

    test('an empty audit completes without contacting a provider or advancing the scheduler', async () => {
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Empty audit', mutationId: 'empty-audit', messages: [] });
        const queued = chats.queueLorebookTask(request({ mode: 'audit' }));
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const result = await executeLorebookAgentJob({ repository: state, chats, lore, job, directories,
            provider: { async *dispatch() { throw new Error('Must not dispatch'); } } });
        expect(result.jobs[0].output.skipped).toBe('no_audit_narrative');
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
    });

    test('corruption recovery resumes an audit after its acknowledged chunk without replaying it as new work', async () => {
        auditStory();
        await maintainRecoveryBases(chats);
        const input = request({ mode: 'audit' });
        const queued = chats.queueLorebookTask(input);
        const first = state.claimNextJob({ kinds: ['lorebook-agent'] });
        await executeLorebookAgentJob({ repository: state, chats, lore, job: first, directories, readSecret: () => 'fixture-secret',
            provider: coreProvider({ update: [{ id, content: 'Recovered first audit chunk.' }] }) });
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable full-audit database');
        recoverUserStateDatabase(directories); open();
        expect(chats.queueLorebookTask(input).runId).toBe(queued.runId);
        expect(state.getGenerationRun(queued.runId).jobs.find(job => job.id === first.id).status).toBe('succeeded');
        let next;
        while ((next = state.claimNextJob({ kinds: ['lorebook-agent'] }))) {
            expect(next.payload.manualChunk).toBeGreaterThan(0);
            await executeLorebookAgentJob({ repository: state, chats, lore, job: next, directories, readSecret: () => 'fixture-secret',
                provider: coreProvider({}) });
        }
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(lore.readEntries([id])[0].entry.content.match(/Recovered first audit chunk\./g)).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.routerLastRunChatLength).toBe(8);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test('explicit manual core edits compose with generic lore changes and preserve other NPC/PC fields', async () => {
        seedCore();
        const { result } = await executeManualAction({
            update: [{ id, content: 'New story.' }],
            appearance: [{ id, content: 'Scar over brow; $& is literal.' }, { id: 'PC', content: 'Windburned face; $& literal.' }],
            equipment: [{ id, content: 'Blue armor.' }, { id: 'PC', content: 'New cloak.' }],
            core: [{ id, field: 'Species', content: 'Elf' }, { id, field: 'Personality', content: 'Confident' }],
        });
        const read = lore.readEntries([id])[0];
        expect(read.renderedCore).toContain('Species: Elf');
        expect(read.renderedCore).toContain('Body: Scar over brow; $& is literal.');
        expect(read.renderedCore).toContain('Worn Equipment: Blue armor.');
        expect(read.renderedCore).toContain('Personality: Confident');
        expect(read.renderedCore).toContain('Combat Profile: Old stats');
        expect(read.entry.content).toContain('New story.');
        const pc = state.getComponent('campaign', chat.chatId, 'tracker').value.playerCharacter;
        expect(pc.bio).toContain('Body: Windburned face; $& literal.');
        expect(pc.bio).toContain('Worn Equipment: New cloak.');
        expect(pc.bio).toContain('Species: Human');
        expect(pc.bio).toContain('Personality: Resolute');
        expect(pc.customUnknown).toEqual({ keep: true });
        expect(result.jobs[0].output).toMatchObject({ affectedCoreIds: [id, 'PC'], trackerChanged: true });
    });

    test.each([
        actionId => ({ appearance: [{ id: actionId, content: '[MAP]Wrong canon[/MAP]' }] }),
        actionId => ({ core: [{ id: actionId, field: 'Unknown field', content: 'Wrong' }] }),
        () => ({ appearance: [{ id: 'NPC:999999', content: 'Wrong target' }] }),
        () => ({ core: [{ id: 'PC', field: 'Species', content: 'Wrong identity' }] }),
        actionId => ({ delete_ids: [actionId], appearance: [{ id: actionId, content: 'Deleted target' }] }),
        () => ({ appearance: [{ id: 'Player card name is not its identity', content: 'Name used as ID' }] }),
        actionId => ({ appearance: [{ id: actionId, content: 'New look.\nSpecies: Elf' }] }),
        () => ({ appearance: [{ id: 'PC', content: 'New look. Personality: Evil' }] }),
    ])('invalid field update rolls back the whole action %#', async makeAction => {
        seedCore();
        const book = lore.getBook('Human readable people');
        const tracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const history = lore.listHistory(chat.chatId);
        await expect(executeManualAction({ update: [{ id, content: 'Must not land.' }], ...makeAction(id) }))
            .rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(lore.getBook('Human readable people')).toEqual(book);
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
        expect(lore.listHistory(chat.chatId)).toEqual(history);
    });

    test('concurrent PC edits reject both proposed PC and lore changes', async () => {
        seedCore();
        await expect(executeManualAction({ appearance: [{ id, content: 'New NPC look' }, { id: 'PC', content: 'Stale PC look' }] },
            () => field('tracker', 'playerCharacter', { name: 'Hand edited card', bio: 'Body: User edit.' })))
            .rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(lore.readEntries([id])[0].renderedCore).toContain('Body: Old look');
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.playerCharacter.bio).toBe('Body: User edit.');
    });

    test('manual core fields use the frozen configured section registry', async () => {
        seedCore();
        field('global-config', 'npcCoreSections', [{ name: 'Oath', id: 'oath' }, { name: 'Body', id: 'body' }]);
        const queued = chats.queueLorebookTask(request());
        field('global-config', 'npcCoreSections', [{ name: 'Later field', id: 'later' }]);
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        await executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch(input) {
                const fields = input.tools.find(tool => tool.function.name === 'commit').function.parameters.properties.core.items.properties.field.enum;
                expect(fields).toEqual(['Oath']);
                yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ core: [{ id, field: 'Oath', content: 'Protect the river.' }] }) };
            } } });
        expect(lore.readEntries([id])[0].renderedCore).toContain('Oath: Protect the river.');
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
    });

    test('an injected completion failure cannot leave an NPC field updated without its PC update', async () => {
        seedCore();
        const book = lore.getBook('Human readable people');
        const tracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const queued = chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        state.testHooks.beforeCommit = () => { throw new Error('Atomic field update failure'); };
        await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: coreProvider({ appearance: [{ id, content: 'New NPC look' }, { id: 'PC', content: 'New PC look' }] }) }))
            .rejects.toThrow('Atomic field update failure');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human readable people')).toEqual(book);
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
    });

    test('acknowledged NPC and PC core edits recover together after primary corruption', async () => {
        seedCore();
        await maintainRecoveryBases(chats);
        const { queued } = await executeManualAction({ appearance: [{ id, content: 'Recovered NPC look.' },
            { id: 'PC', content: 'Recovered PC look.' }] });
        const expectedTracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const expectedLore = lore.readEntries([id])[0];
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable atomic core database');
        recoverUserStateDatabase(directories); open();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueLorebookTask(request()).runId).toBe(queued.runId);
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(expectedTracker);
        expect(lore.readEntries([id])[0]).toEqual(expectedLore);
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test('new NPC relationships are allocated, clamped and acknowledged under actual compact IDs', async () => {
        field('campaign-config', 'npcRelationshipBars', true);
        const { result, queued } = await executeManualAction({
            record: [{ category: 'NPC', label: 'Mira', keys: ['Mira'], fields: { Body: 'River pilot.' }, content: '' },
                { category: 'NPC', label: 'Bren', keys: ['Bren'], content: 'Mira’s rival.' }],
            rel: [{ id: '$record:0', field: 'friendship', delta: 999 }, { id: '$record:0', field: 'affection', delta: -15 },
                { id: '$record:1', field: 'friendship', delta: -30 }],
        });
        const output = result.jobs[0].output;
        expect(output.initializedRelationshipCount).toBe(2);
        expect(output.created).toHaveLength(2);
        const ids = output.created.map(item => item.id);
        expect(ids.every(id => /^NPC:[1-9]\d*$/.test(id))).toBe(true);
        const tracker = state.getComponent('campaign', chat.chatId, 'tracker').value;
        expect(tracker.npcRelationshipValues[ids[0]]).toEqual({ friendship: 150, affection: -15 });
        expect(tracker.npcRelationshipValues[ids[1]]).toEqual({ friendship: -30, affection: 0 });
        expect(tracker.npcRelationshipValues[id]).toBeUndefined();
        expect(tracker.npcRelationshipLog[ids[0]]).toHaveLength(2);
        expect(tracker.npcRelationshipLog[ids[0]][0].source).toBe('lorebook_initial');
        expect(JSON.stringify(tracker)).not.toContain('$created:');
        expect(JSON.stringify(tracker)).not.toContain('$record:');
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toEqual(expect.arrayContaining(ids));
        close(); open();
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value).toEqual(tracker);
        expect(state.getGenerationRun(queued.runId).jobs[0].output.created).toEqual(output.created);
        expect(chats.queueLorebookTask(request()).runId).toBe(queued.runId);
    });

    test.each([
        { id: 'NPC:1', field: 'friendship', delta: 5 }, { id: '$record:1', field: 'friendship', delta: 5 },
        { id: '$record:0', field: 'unknown', delta: 5 }, { id: '$record:0', field: 'friendship', delta: 1.5 },
        { id: '$record:0', field: 'friendship', delta: 10001 },
    ])('invalid initial relationship rolls back new NPC creation %#', async rel => {
        field('campaign-config', 'npcRelationshipBars', true);
        const before = lore.catalog({ scopeId: chat.chatId });
        await expect(executeManualAction({ record: [{ category: 'NPC', label: 'Must not exist', content: 'New NPC' }], rel: [rel] }))
            .rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual(before);
    });

    test('relationship initialization is refused when disabled', async () => {
        const action = { record: [{ category: 'NPC', label: 'Must not exist', content: 'New NPC' }],
            rel: [{ id: '$record:0', field: 'friendship', delta: 5 }] };
        field('campaign-config', 'npcRelationshipBars', false);
        await expect(executeManualAction(action)).rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
    });

    test.each(['duplicate', 'not-npc'])('relationship initialization refuses %s targets atomically', async reason => {
        field('campaign-config', 'npcRelationshipBars', true);
        const rel = { id: '$record:0', field: 'friendship', delta: 5 };
        await expect(executeManualAction({ record: [{ category: reason === 'not-npc' ? 'LOC' : 'NPC',
            label: 'Must not exist', content: 'Temporary fixture.' }], rel: reason === 'duplicate' ? [rel, rel] : [rel] }))
            .rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
    });

    test('a concurrent tracker edit rejects new NPC creation and its starting relationship together', async () => {
        field('campaign-config', 'npcRelationshipBars', true);
        await expect(executeManualAction({ record: [{ category: 'NPC', label: 'Must not exist', content: 'Temporary fixture.' }],
            rel: [{ id: '$record:0', field: 'friendship', delta: 5 }] },
        () => field('tracker', 'npcRelationshipValues', { [id]: { friendship: 42, affection: 0 } })))
            .rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.npcRelationshipValues[id].friendship).toBe(42);
    });

    test('corruption recovery preserves actual relationship IDs and never installs temporary references', async () => {
        field('campaign-config', 'npcRelationshipBars', true);
        await maintainRecoveryBases(chats);
        const { queued } = await executeManualAction({ record: [{ category: 'NPC', label: 'Mira', content: 'River pilot.' }],
            rel: [{ id: '$record:0', field: 'friendship', delta: 25 }] });
        const expected = state.getComponent('campaign', chat.chatId, 'tracker');
        const newId = state.getGenerationRun(queued.runId).jobs[0].output.created[0].id;
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable relationship database');
        recoverUserStateDatabase(directories); open();
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.queueLorebookTask(request()).runId).toBe(queued.runId);
        expect(lore.readEntries([newId])[0].entry.comment).toBe('Mira');
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(expected);
        expect(expected.value.npcRelationshipValues[newId].friendship).toBe(25);
        expect(JSON.stringify(expected.value)).not.toContain('$created:');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test('a failed atomic new-NPC commit leaves neither lore nor relationship state', async () => {
        field('campaign-config', 'npcRelationshipBars', true);
        const tracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const queued = chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const args = { repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: coreProvider({ record: [{ category: 'NPC', label: 'Mira', content: 'River pilot.' }],
                rel: [{ id: '$record:0', field: 'friendship', delta: 20 }] }) };
        state.testHooks.beforeCommit = () => { throw new Error('Atomic creation failure'); };
        await expect(executeLorebookAgentJob(args)).rejects.toThrow('Atomic creation failure');
        delete state.testHooks.beforeCommit;
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
        await executeLorebookAgentJob(args);
        const result = state.getGenerationRun(queued.runId);
        expect(result.status).toBe('finalized');
        const newId = result.jobs[0].output.created[0].id;
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.npcRelationshipValues[newId].friendship).toBe(20);
    });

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
        expect(captures[0].messages[0].content).toContain('## NPC CORE UPDATES');
        expect(captures[0].messages[0].content).toContain('## FIRST-PARTY TOOL CONTRACT');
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
        { transcript: 'Forged story' }, { systemPrompt: 'Forged prompt' }, { mode: 'unknown' },
        { mode: 'cleanup', entryIds: [] }, { mode: 'cleanup', entryIds: ['Book::0'] },
        { mode: 'cleanup', entryIds: ['NPC:1', 'NPC:1'] }, { entryIds: ['NPC:1'] },
        { mode: 'audit', lookback: 1 }, { mode: 'audit', entryIds: ['NPC:1'] },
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

    test.each([false, true])('keyword activation is curated atomically, including pinned entries (pinned: %s)', async pinned => {
        lore.saveScopeState({ scopeId: chat.chatId, mutationId: 'keyword-fixture', expectedRevision: 0,
            state: { keywordActivatedKeys: [id], pinnedRouterKeys: pinned ? [id] : [] } });
        chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        await executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch(input) {
                expect(input.messages[1].content).toContain(`### [NEWLY ACTIVATED] Sera Venn${pinned ? ' [PINNED]' : ''}\nID: ${id}`);
                expect(input.messages[1].content).not.toContain(`${id} | Sera Venn`);
                yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ deactivate: [id] }) };
            } } });
        expect(lore.getScopeState(chat.chatId).value).toMatchObject({
            activeRouterKeys: pinned ? [id] : [], keywordActivatedKeys: [], pinnedRouterKeys: pinned ? [id] : [],
        });
    });

    test('read and grep observations exclude relational MAP data while keeping chronicle intact', async () => {
        const content = 'Public café.';
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'map-observation', operations: [
            { op: 'replace', id, content },
            { op: 'create', book: 'Human readable places', category: 'LOC', label: 'Secret Camp', content: 'Quiet clearing.',
                map: { document: { version: 3, site: 'Secret Camp', kind: 'DUNGEON',
                    areas: [{ id: 'den', name: 'private-coordinate', knowledge: 'UNREVEALED', geometry: ['private-coordinate vault'], connections: [] }], assets: [] } } },
        ] });
        chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        let round = 0;
        await executeLorebookAgentJob({ repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch(input) {
                if (round++ === 0) {
                    yield { type: 'tool_call', id: 'read', name: 'read_entry', arguments: JSON.stringify({ id }) };
                    yield { type: 'tool_call', id: 'grep-private', name: 'grep_lore', arguments: JSON.stringify({ query: 'private-coordinate' }) };
                    yield { type: 'tool_call', id: 'grep-public', name: 'grep_lore', arguments: JSON.stringify({ query: 'café' }) };
                } else {
                    const observations = input.messages.filter(message => message.role === 'tool');
                    expect(observations).toHaveLength(3);
                    expect(observations[0].content).toContain('Public café.');
                    expect(observations[1].content).not.toContain(id);
                    expect(observations[1].content).not.toContain('Secret Camp');
                    expect(observations[2].content).toContain(id);
                    expect(JSON.stringify(observations)).not.toMatch(/private-coordinate|\[MAP\]/);
                    yield { type: 'tool_call', name: 'commit', arguments: '{}' };
                }
            } } });
        expect(lore.readEntries([id])[0].entry.content).toBe(content);
    });

    test.each(['record', 'update', 'rewrite', 'cleanup'])('unowned protected content rolls back the entire %s pass', async mode => {
        const original = lore.getBook('Human readable people');
        const scope = lore.getScopeState(chat.chatId);
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const content = '[MAP]Forged objective coordinates.[/MAP]';
        const action = mode === 'record'
            ? { update: [{ id, content: 'Valid sibling change.' }], record: [{ category: 'LOC', label: 'Forged map', content }] }
            : mode === 'cleanup' ? { rewrite: [{ id, content }] }
                : { [mode]: [{ id, content }] };
        if (mode === 'cleanup') await expect(executeCleanup(action)).rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        else {
            chats.queueLorebookTask(request());
            const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
            await expect(executeLorebookAgentJob({ repository: state, chats, lore, job, directories,
                readSecret: () => 'fixture-secret', provider: coreProvider(action) }))
                .rejects.toMatchObject({ code: 'LOREBOOK_AGENT_INVALID_ACTION' });
        }
        expect(lore.getBook('Human readable people')).toEqual(original);
        expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test.each(['update', 'direct', 'cleanup', 'audit'])('legacy tag mode cannot silently route a manual %s task through a different contract', mode => {
        field('global-config', 'routerBasicMode', true);
        expect(() => chats.queueLorebookTask(request({ mode, instruction: mode === 'direct' ? 'Do work.' : '' })))
            .toThrow(expect.objectContaining({ code: 'LEGACY_LOREBOOK_MODE_UNSUPPORTED' }));
        expect(state.getActiveGenerationRun(chat.chatId)).toBeNull();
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

    test.each(['rewrite', 'consolidate'])('generic %s preserves entity_fields and rejects embedded CORE/MAP markers', async verb => {
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'seed-protected-content', operations: [
            { op: 'setFields', id, fields: { Species: 'Human', Body: 'Tall, dark hair.' } },
            { op: 'replace', id, content: 'Old story.' },
        ] });
        let targetId;
        if (verb === 'consolidate') {
            const duplicate = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'protected-duplicate',
                operations: [{ op: 'create', book: 'Human readable people', category: 'NPC', label: 'Sera duplicate', content: 'Same captain.' }] });
            targetId = duplicate.affectedIds[0];
        }
        const queued = chats.queueLorebookTask(request());
        const job = state.claimNextJob({ kinds: ['lorebook-agent'] });
        const args = { repository: state, chats, lore, job, directories, readSecret: () => 'fixture-secret',
            provider: { async *dispatch() {
                yield { type: 'tool_call', name: 'commit', arguments: JSON.stringify({ [verb]: [verb === 'rewrite'
                    ? { id, content: 'Condensed story.' }
                    : { survivor: id, targets: [targetId], content: 'Condensed story.' }] }) };
            } } };
        await executeLorebookAgentJob(args);
        const read = lore.readEntries([id])[0];
        expect(read.renderedCore).toContain('Species: Human');
        expect(read.renderedCore).toContain('Body: Tall, dark hair.');
        expect(read.entry.content).toBe('Condensed story.');
        expect(state.getGenerationRun(queued.runId).status).toBe('finalized');
    });
});
