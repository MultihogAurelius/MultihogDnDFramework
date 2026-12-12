import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('atomic scoped World History purge', () => {
    let root, app, chats, lore, state, chat, ids;
    function open() {
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }, { reconcileProjections: false });
        state = new MultihogRepository(root);
    }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function field(component, key, value) {
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component,
            expectedRevision: state.getComponent('campaign', chat.chatId, component).revision,
            mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: key, value }] });
    }
    const inspect = (includeSkeleton = true) => state.inspectWorldHistory({ chatId: chat.chatId, includeSkeleton }, lore);
    const request = (inspection = inspect()) => ({ chatId: chat.chatId, inspection,
        mutationId: crypto.randomUUID(), confirmation: 'PURGE_WORLD_HISTORY' });
    const purge = input => state.purgeWorldHistory(input, lore);
    const entry = (label, extensions) => ({ comment: label, key: [label], content: `${label} content`, extensions });
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'world-history-')); open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Mutable title', mutationId: 'chat',
            messages: [{ is_user: true, mes: 'Keep this chat.' }] });
        field('campaign-config', 'lorebookScopeId', 'independent-scope');
        field('tracker', 'currentMemo', 'Keep memo and time.');
        field('scheduler', 'worldProgressionLastFiredAtMinutes', 1440);
        field('scheduler', 'worldProgressionLastFiredPeriodLabel', 'Day 2, 12:00 AM');
        field('scheduler', 'worldProgressionLocationLastAdvanced', { Ward: 'Day 2' });
        field('scheduler', 'mapEvolutionLastFiredBySite', { 'LOC:999': 'Keep map clock.' });
        field('map', 'worldProgressionSkeletonAtmosphereSummary', 'Seed summary');
        field('map', 'mapEvolutionWorldReportApplications', { 'LOC:999': { appliedReports: ['WORLD:1'] } });
        field('map', 'mapEvolutionThreadsBySite', { 'LOC:999': [{ summary: 'Keep causal memory.' }] });
        const result = lore.replaceBook('Human notes with no special suffix', { custom: 'Keep book metadata', entries: {
            0: entry('Report', { rpgCategory: 'WORLD', rpgWorldProgression: { periodLabel: 'Day 2' } }),
            1: entry('Seed', { rpgCategory: 'FAC', rpgSkeleton: true }),
            2: entry('Ordinary world lore', { rpgCategory: 'WORLD', custom: 'Keep extension' }),
            3: entry('Location', { rpgCategory: 'LOC' }),
        } }, { scopeId: 'independent-scope' });
        ids = Object.values(result.data.entries).map(row => row.extensions.multihogStableId);
        lore.replaceBook('Misleading_World', { entries: { 0: entry('Foreign report',
            { rpgCategory: 'WORLD', rpgWorldProgression: { periodLabel: 'Day 2' } }) } }, { scopeId: 'foreign-scope' });
        lore.saveScopeState({ scopeId: 'independent-scope', expectedRevision: 0, mutationId: 'scope', state: {
            activeRouterKeys: [ids[1], ids[3]], activeWorldKeys: [ids[0], ids[2]], pinnedRouterKeys: ids,
            keywordActivatedKeys: ids, campaignBooks: ['Human notes with no special suffix'], routerLog: [{ action: 'Keep log' }],
        } });
    });
    afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

    test('inspection is read-only and selects metadata-tagged IDs regardless of book names', () => {
        const before = lore.getScopeState('independent-scope');
        const result = inspect();
        expect(result).toMatchObject({ chatId: chat.chatId, scopeId: 'independent-scope', entryIds: ids.slice(0, 2),
            worldCleared: 1, skeletonCleared: 1, expectedScopeRevision: before.revision });
        expect(lore.getScopeState('independent-scope')).toEqual(before);
        expect(inspect(false)).toMatchObject({ entryIds: [ids[0]], skeletonCleared: 0 });
        expect(() => state.inspectWorldHistory({ chatId: 'missing' }, lore)).toThrow(expect.objectContaining({ code: 'CHAT_NOT_FOUND' }));
    });

    test('purges only inspected rows with one acknowledgement, preserves ordinary lore and unrelated state, and retries once', () => {
        const input = request(), originalChat = chats.getChat(chat.chatId);
        const result = purge(input);
        expect(result).toMatchObject({ ok: true, worldCleared: 1, skeletonCleared: 1, affectedIds: ids.slice(0, 2),
            projection: { healthy: true, dirtyBooks: 0 } });
        expect(purge(input)).toEqual(result);
        expect(lore.readEntries(ids.slice(0, 2))).toEqual([]);
        expect(lore.readEntries(ids.slice(2))).toHaveLength(2);
        expect(lore.getBook('Human notes with no special suffix').custom).toBe('Keep book metadata');
        expect(lore.catalog({ scopeId: 'foreign-scope' })).toHaveLength(1);
        const scope = lore.getScopeState('independent-scope').value;
        expect(scope).toMatchObject({ activeRouterKeys: [ids[3]], activeWorldKeys: [ids[2]],
            pinnedRouterKeys: ids.slice(2), keywordActivatedKeys: ids.slice(2), routerLog: [{ action: 'Keep log' }] });
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value).toMatchObject({
            worldProgressionLastFiredAtMinutes: -1, worldProgressionLastFiredPeriodLabel: '',
            worldProgressionLocationLastAdvanced: {}, mapEvolutionLastFiredBySite: { 'LOC:999': 'Keep map clock.' } });
        expect(state.getComponent('campaign', chat.chatId, 'map').value).toMatchObject({
            worldProgressionSkeletonAtmosphereSummary: '', mapEvolutionWorldReportApplications: {},
            mapEvolutionThreadsBySite: { 'LOC:999': [{ summary: 'Keep causal memory.' }] } });
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toBe('Keep memo and time.');
        expect(chats.getChat(chat.chatId)).toEqual(originalChat);
    });

    test('report-only purge retains Skeleton entries and the generated summary', () => {
        expect(purge(request(inspect(false)))).toMatchObject({ worldCleared: 1, skeletonCleared: 0 });
        expect(lore.readEntries([ids[1]])).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'map').value.worldProgressionSkeletonAtmosphereSummary).toBe('Seed summary');
    });

    test('skeleton-only purge preserves reports, ordinary lore and progression state', () => {
        const inspection = state.inspectWorldHistory({ chatId: chat.chatId, skeletonOnly: true }, lore);
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const map = state.getComponent('campaign', chat.chatId, 'map');
        expect(purge(request(inspection))).toMatchObject({ worldCleared: 0, skeletonCleared: 1, affectedIds: [ids[1]] });
        expect(lore.readEntries(ids).map(row => row.id)).toEqual([ids[0], ...ids.slice(2)]);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(map);
    });

    test('creates a first seed after clearing a skeleton, rejects stale inspection and safely retries', () => {
        purge(request(state.inspectWorldHistory({ chatId: chat.chatId, skeletonOnly: true }, lore)));
        const target = state.inspectSkeletonCreation({ chatId: chat.chatId }, lore);
        const draft = { chatId: chat.chatId, revision: target.revision, mutationId: 'manual-seed',
            category: 'LOC', label: 'New Harbor', content: 'Ships gather at the breakwater.' };
        const added = state.commitSkeletonCreation(draft, lore);
        expect(state.commitSkeletonCreation(draft, lore)).toEqual(added);
        expect(() => state.commitSkeletonCreation({ ...draft, mutationId: 'stale-seed' }, lore))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.readEntries([added.entryId])).toMatchObject([{ book: target.book, category: 'LOC', entry: {
            comment: 'LOCATION: New Harbor', content: '[Day 0 Baseline]\nShips gather at the breakwater.',
            disable: true, extensions: { rpgSkeleton: true },
        } }]);
        expect(lore.catalog({ scopeId: 'independent-scope' }).map(row => row.id)).toContain(added.entryId);
    });

    test.each(['scheduler', 'map', 'campaign-config', 'scope', 'book', 'new-report'])('rejects a changed %s before any purge write', kind => {
        const input = request();
        if (kind === 'scope') lore.saveScopeState({ scopeId: 'independent-scope', expectedRevision: 1,
            mutationId: 'scope-edit', state: { pinnedRouterKeys: [ids[3]] } });
        else if (kind === 'book') lore.commitEntries({ scopeId: 'independent-scope', mutationId: 'book-edit',
            operations: [{ op: 'replace', id: ids[2], content: 'Hand edit.' }] });
        else if (kind === 'new-report') lore.replaceBook('New report book', { entries: { 0: entry('New report',
            { rpgCategory: 'WORLD', rpgWorldProgression: { periodLabel: 'Day 3' } }) } }, { scopeId: 'independent-scope' });
        else field(kind, kind === 'scheduler' ? 'worldProgressionLastFiredAtMinutes'
            : kind === 'map' ? 'worldProgressionSkeletonAtmosphereSummary' : 'lorebookScopeId', kind === 'scheduler' ? 1500 : 'Hand edit');
        expect(() => purge(input)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.readEntries(ids)).toHaveLength(4);
        expect(state.database.prepare('SELECT 1 FROM multihog_generation_receipts WHERE mutation_id = ?').get(input.mutationId)).toBeUndefined();
    });

    test('refuses a shared target book rather than modifying another campaign', () => {
        state.database.prepare(`INSERT INTO scope_books(scope_id,lorebook_id,created_at)
            SELECT 'another-scope', id, 1 FROM lorebooks WHERE name = ?`).run('Human notes with no special suffix');
        expect(() => inspect()).toThrow(expect.objectContaining({ code: 'SHARED_LOREBOOK_CONFLICT' }));
        expect(lore.readEntries(ids)).toHaveLength(4);
    });

    test('queued required work blocks the purge rather than racing its result', () => {
        const input = request();
        const profile = state.saveGenerationProfile({ name: 'Fixture', provider: 'openai', config: { model: 'mock' },
            expectedRevision: 0, mutationId: 'profile' });
        chats.queueTrackerTask({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            profileId: profile.id, expectedProfileRevision: profile.revision, mutationId: 'queued-tracker', options: { mode: 'update' } });
        expect(() => purge(input)).toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
        expect(lore.readEntries(ids)).toHaveLength(4);
    });

    test('requires explicit confirmation and an unchanged inspected contract', () => {
        const input = request();
        expect(() => purge({ ...input, confirmation: '' })).toThrow(expect.objectContaining({ status: 428 }));
        expect(() => purge({ ...input, chatId: 'foreign-chat' })).toThrow(expect.objectContaining({ status: 428 }));
        expect(() => purge({ ...input, inspection: { ...input.inspection, entryIds: [ids[3]] } }))
            .toThrow(expect.objectContaining({ code: 'INVALID_WORLD_HISTORY_REQUEST' }));
        expect(lore.readEntries(ids)).toHaveLength(4);
    });

    test('a commit failure rolls back entries, state, history and receipts together', () => {
        const input = request(), scope = lore.getScopeState('independent-scope');
        const map = state.getComponent('campaign', chat.chatId, 'map'), history = lore.listHistory('independent-scope');
        state.testHooks.beforeCommit = () => { throw new Error('injected purge fault'); };
        expect(() => purge(input)).toThrow('injected purge fault');
        delete state.testHooks.beforeCommit;
        expect(lore.readEntries(ids)).toHaveLength(4);
        expect(lore.getScopeState('independent-scope')).toEqual(scope);
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(map);
        expect(lore.listHistory('independent-scope')).toEqual(history);
        expect(purge(input)).toMatchObject({ ok: true });
    });

    test('scoped purge bypasses worlds/*.json projections and remains idempotent across retries', () => {
        const input = request();
        lore.testHooks.beforeProjectionPublish = () => { throw new Error('injected projection fault'); };
        expect(purge(input)).toMatchObject({ ok: true, projection: { healthy: true, dirtyBooks: 0 } });
        expect(lore.readEntries(ids.slice(0, 2))).toEqual([]);
        delete lore.testHooks.beforeProjectionPublish;
        expect(purge(input)).toMatchObject({ ok: true, projection: { healthy: true, dirtyBooks: 0 } });
    });

    test('an acknowledged purge survives corrupted-primary recovery and remains idempotent', async () => {
        await maintainRecoveryBases(chats);
        const input = request(), result = purge(input);
        const expectedScope = lore.getScopeState('independent-scope');
        const expectedMap = state.getComponent('campaign', chat.chatId, 'map');
        close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'deliberately corrupt primary');
        recoverUserStateDatabase({ root }); open();
        expect(lore.readEntries(ids.slice(0, 2))).toEqual([]);
        expect(lore.getScopeState('independent-scope')).toEqual(expectedScope);
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(expectedMap);
        expect(purge(input)).toEqual(result);
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(state.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
});
