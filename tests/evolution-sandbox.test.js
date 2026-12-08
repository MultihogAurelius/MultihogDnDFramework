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

describe('atomic deterministic Evolution Testing Ground commands', () => {
    let root, app, chats, lore, state, chat, siteId;
    function open() {
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }, { reconcileProjections: false });
        state = new MultihogRepository(root);
    }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function field(component, key, value, mutationId = key) {
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component,
            expectedRevision: state.getComponent('campaign', chat.chatId, component).revision,
            mutationId, operations: [{ type: 'set', path: key, value }] });
    }
    function request(command, mutationId = 'sandbox') {
        return { chatId: chat.chatId, expectedRevisions: Object.fromEntries(['tracker', 'map', 'scheduler', 'campaign-config']
            .map(component => [component, state.getComponent('campaign', chat.chatId, component).revision])),
        mutationId, command, siteId, expectedBookRevision: lore.getBookRevision('Human atlas') };
    }
    const transaction = { operation_id: 'sandbox-add', operations: [{ op: 'ADD_ASSET', evidence: 'CONFIRMED',
        name: 'Raven', kind: 'CREATURE', location: 'square', state: 'ACTIVE', knowledge: 'UNREVEALED',
        origin: 'DEBUG_SANDBOX', cause: 'Flew in from the forest.' }] };
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-sandbox-')); open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Sandbox', mutationId: 'chat' });
        field('tracker', 'currentMemo', '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]\n[QUESTS]\nKeep me.\n[/QUESTS]');
        lore.replaceBook('Human atlas', { entries: { 0: { uid: 0, comment: 'Old Ward', key: ['Old Ward'],
            custom: 'keep', extensions: { rpgCategory: 'LOC', custom: 'keep' }, content: '[CORE]\nKeep this core.\n[/CORE]\n[MAP]\n'
                + JSON.stringify({ version: 3, site: 'Old Ward', kind: 'SETTLEMENT', areas: [{ id: 'square',
                    name: 'Square', knowledge: 'KNOWN', connections: [], geometry: ['Empty square.'] }], assets: [] }) + '\n[/MAP]' } } },
        { scopeId: chat.chatId });
        siteId = lore.catalog({ scopeId: chat.chatId })[0].id;
    });
    afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

    test('time edits are acknowledged, idempotent and preserve unrelated memo sections', () => {
        const input = request({ type: 'advance-time', minutes: 60 });
        const result = state.commitEvolutionSandbox(input, lore);
        expect(result).toMatchObject({ ok: true, timeLabel: 'Day 2, 07:00 AM' });
        expect(state.commitEvolutionSandbox(input, lore)).toEqual(result);
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('Keep me.');
        expect(state.listTrackerHistory(chat.chatId).history.memoHistory).toHaveLength(1);
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
    });

    test('Testing Ground time edits honor the owning scheduler clock format', () => {
        field('scheduler', 'use24hTime', true);
        const result = state.commitEvolutionSandbox(request({ type: 'advance-time', minutes: 60 }), lore);
        expect(result.timeLabel).toBe('Day 2, 07:00');
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('Day 2, 07:00');
    });

    test('map, causal memory and bounded lore history commit together and preserve extensions', () => {
        const result = state.commitEvolutionSandbox(request({ type: 'map-transaction', transaction }), lore);
        expect(result).toMatchObject({ affectedIds: [siteId], undoAvailable: true });
        expect(result.createdAssets).toHaveLength(1);
        expect(lore.readEntries([siteId])[0].entry).toMatchObject({ custom: 'keep', extensions: { custom: 'keep' } });
        expect(lore.readEntries([siteId])[0].renderedCore).toContain('Keep this core.');
        expect(state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionThreadsBySite[siteId]).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });

    test('manual map inspection and replacement own only the captured scoped map payload', () => {
        const view = state.inspectManualMap({ chatId: chat.chatId, siteId });
        expect(view).toMatchObject({ chatId: chat.chatId, scopeId: chat.chatId, siteId, bookRevision: 1 });
        const beforeTracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const beforeMap = state.getComponent('campaign', chat.chatId, 'map');
        const beforeScope = lore.getScopeState(chat.chatId);
        const document = structuredClone(view.document); document.areas[0].geometry = ['A new fountain.'];
        const input = { chatId: view.chatId, siteId, expectedBookRevision: view.bookRevision, expectedRevisions: view.expectedRevisions,
            command: { type: 'replace-map', document }, mutationId: 'manual-map' };
        const result = state.commitEvolutionSandbox(input, lore);
        expect(result).toMatchObject({ mapReplaced: true, entryId: siteId, mutationId: input.mutationId, undoAvailable: true });
        expect(state.commitEvolutionSandbox(input, lore)).toEqual(result);
        expect(result.document).toBeUndefined();
        expect(JSON.stringify(result).length).toBeLessThan(1024);
        expect(lore.readEntries([siteId])[0].entry).toMatchObject({ custom: 'keep', disable: true, extensions: { custom: 'keep' } });
        expect(lore.readEntries([siteId])[0].renderedCore).toContain('Keep this core.');
        expect(lore.getMap(siteId).document.areas[0].geometry).toContain('A new fountain.');
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(beforeTracker);
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(beforeMap);
        expect(lore.getScopeState(chat.chatId)).toEqual(beforeScope);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });

    test('manual maps reject stale captures, foreign entries, hosting changes and invalid JSON shapes', () => {
        const view = state.inspectManualMap({ chatId: chat.chatId, siteId });
        const base = { chatId: chat.chatId, siteId, expectedBookRevision: view.bookRevision, expectedRevisions: view.expectedRevisions,
            command: { type: 'replace-map', document: view.document }, mutationId: 'invalid-manual-map' };
        const before = lore.getBook('Human atlas');
        expect(() => state.inspectManualMap({ chatId: chat.chatId, siteId: 'LOC:999' })).toThrow(expect.objectContaining({ code: 'MAP_SCOPE_CONFLICT' }));
        expect(() => state.commitEvolutionSandbox({ ...base, expectedBookRevision: 99 }, lore)).toThrow();
        for (const document of [null, [], { ...view.document, site: 'Different site' },
            { ...view.document, kind: 'DUNGEON', hostSite: 'Elsewhere', hostBrief: 'Rehosted' },
            { ...view.document, bloated: 'x'.repeat(1024 * 1024) }]) {
            expect(() => state.commitEvolutionSandbox({ ...base, command: { type: 'replace-map', document } }, lore)).toThrow();
        }
        field('tracker', 'lastDelta', 'Independent edit');
        expect(() => state.commitEvolutionSandbox(base, lore)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.getBook('Human atlas')).toEqual(before); expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });

    test('manual map fault rolls back all rows/history and an acknowledged replacement survives corrupt-primary recovery', async () => {
        const view = state.inspectManualMap({ chatId: chat.chatId, siteId });
        const document = structuredClone(view.document); document.areas[0].geometry = ['Recovered fountain.'];
        const input = { chatId: chat.chatId, siteId, expectedBookRevision: view.bookRevision, expectedRevisions: view.expectedRevisions,
            mutationId: 'recover-manual-map', command: { type: 'replace-map', document } };
        const before = lore.getBook('Human atlas');
        state.testHooks.beforeCommit = () => { throw new Error('injected manual-map fault'); };
        expect(() => state.commitEvolutionSandbox(input, lore)).toThrow('injected manual-map fault');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human atlas')).toEqual(before); expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        await maintainRecoveryBases(chats);
        const result = state.commitEvolutionSandbox(input, lore);
        close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable manual map');
        recoverUserStateDatabase({ root, worlds: path.join(root, 'worlds'), chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups') }); open();
        expect(state.commitEvolutionSandbox(input, lore)).toEqual(result);
        expect(lore.getMap(siteId).document.areas[0].geometry).toContain('Recovered fountain.');
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('a commit fault rolls back map, memory and undo together', () => {
        const before = lore.getBook('Human atlas');
        const memory = state.getComponent('campaign', chat.chatId, 'map');
        state.testHooks.beforeCommit = () => { throw new Error('injected sandbox fault'); };
        expect(() => state.commitEvolutionSandbox(request({ type: 'map-transaction', transaction }), lore)).toThrow('injected sandbox fault');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human atlas')).toEqual(before);
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(memory);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });

    test('stale component/book revisions and foreign compact IDs cannot overwrite state', () => {
        const input = request({ type: 'map-transaction', transaction });
        field('tracker', 'lastDelta', 'Hand edit.');
        expect(() => state.commitEvolutionSandbox(input, lore)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const fresh = request({ type: 'map-transaction', transaction });
        expect(() => state.commitEvolutionSandbox({ ...fresh, expectedBookRevision: 999 }, lore)).toThrow();
        expect(() => state.commitEvolutionSandbox({ ...fresh, siteId: 'LOC:999' }, lore)).toThrow(expect.objectContaining({ code: 'MAP_SCOPE_CONFLICT' }));
        expect(lore.readEntries([siteId])[0].entry.content).not.toContain('Raven');
    });

    test('clearing causal memory preserves map occupancy, campaign time and clocks', () => {
        state.commitEvolutionSandbox(request({ type: 'map-transaction', transaction }), lore);
        field('scheduler', 'mapEvolutionLastFiredBySite', { [siteId]: '06:00 AM, Day 2' });
        const entry = lore.readEntries([siteId]);
        const tracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        state.commitEvolutionSandbox(request({ type: 'clear-memory' }, 'clear-memory'), lore);
        expect(lore.readEntries([siteId])).toEqual(entry);
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(state.getComponent('campaign', chat.chatId, 'map').value.mapEvolutionThreadsBySite[siteId]).toBeUndefined();
    });

    test('an open generation barrier blocks deterministic sandbox edits', () => {
        chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'open-turn', userMessage: { is_user: true, mes: 'Wait.' } });
        expect(() => state.commitEvolutionSandbox(request({ type: 'advance-time', minutes: 60 }), lore))
            .toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
        expect(() => state.commitEvolutionSandbox(request({ type: 'detach-map' }, 'detach-open-turn'), lore))
            .toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
    });

    test('map removal atomically cleans only its ID-owned state and retains unrelated lore and metadata', () => {
        state.commitEvolutionSandbox(request({ type: 'map-transaction', transaction }), lore);
        field('map', 'mapEvolutionSelectedSiteIds', [siteId, 'LOC:900']);
        field('map', 'mapEvolutionWorldReportApplications', { [siteId]: { report: 'used' }, 'LOC:900': { report: 'keep' } });
        field('scheduler', 'mapEvolutionLastFiredBySite', { [siteId]: '06:00 AM, Day 2', 'LOC:900': 'Keep clock' });
        field('scheduler', 'mapEvolutionIntervalHoursBySite', { [siteId]: 4, 'LOC:900': 8 });
        field('scheduler', 'mapEvolutionLastSiteId', siteId);
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'obsolete-attachment', operations: [{ op: 'patch', id: siteId,
            disabled: true, extensions: { multihogDungeonMap: { obsolete: true } } }] });
        const tracker = state.getComponent('campaign', chat.chatId, 'tracker');
        const input = request({ type: 'detach-map' }, 'remove-map');
        const beforeBook = lore.getBook('Human atlas');
        const beforeMap = state.getComponent('campaign', chat.chatId, 'map');
        const beforeScheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        state.testHooks.beforeCommit = () => { throw new Error('detach fault'); };
        expect(() => state.commitEvolutionSandbox(input, lore)).toThrow('detach fault');
        delete state.testHooks.beforeCommit;
        expect(lore.getBook('Human atlas')).toEqual(beforeBook);
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(beforeMap);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(beforeScheduler);
        const result = state.commitEvolutionSandbox(input, lore);
        expect(result).toMatchObject({ ok: true, mapRemoved: true, entryId: siteId, affectedIds: [siteId] });
        expect(state.commitEvolutionSandbox(input, lore)).toEqual(result);
        const entry = lore.readEntries([siteId])[0].entry;
        expect(lore.readEntries([siteId])[0].renderedCore).toContain('Keep this core.');
        expect(entry.content).not.toContain('[MAP]');
        expect(entry).toMatchObject({ custom: 'keep', disable: false, extensions: { custom: 'keep', multihogStableId: siteId } });
        expect(entry.extensions).not.toHaveProperty('multihogDungeonMap');
        expect(entry.extensions).not.toHaveProperty('multihogDungeonMapOperationIds');
        expect(state.getComponent('campaign', chat.chatId, 'map').value).toMatchObject({ mapEvolutionSelectedSiteIds: ['LOC:900'],
            mapEvolutionBacklogBySite: {}, mapEvolutionThreadsBySite: {}, mapEvolutionWorldReportApplications: { 'LOC:900': { report: 'keep' } } });
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value).toMatchObject({ mapEvolutionLastSiteId: '',
            mapEvolutionLastFiredBySite: { 'LOC:900': 'Keep clock' }, mapEvolutionIntervalHoursBySite: { 'LOC:900': 8 } });
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(tracker);
    });

    test('map removal rejects stale book/component targets and can clean up malformed map JSON', () => {
        const stale = request({ type: 'detach-map' });
        field('map', 'mapEvolutionSelectedSiteIds', [siteId]);
        expect(() => state.commitEvolutionSandbox(stale, lore)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const fresh = request({ type: 'detach-map' });
        expect(() => state.commitEvolutionSandbox({ ...fresh, expectedBookRevision: 999 }, lore)).toThrow();
        expect(() => state.commitEvolutionSandbox({ ...fresh, siteId: 'LOC:999' }, lore)).toThrow();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'preserve-notes', operations: [
            { op: 'replace', id: siteId, content: 'Preserve malformed-map notes.' },
            { op: 'patch', id: siteId, extensions: { multihogDungeonMap: { broken: true } } },
        ] });
        state.commitEvolutionSandbox(request({ type: 'detach-map' }, 'detach-malformed'), lore);
        const detached = lore.readEntries([siteId])[0].entry;
        expect(detached.content).toContain('Preserve malformed-map notes.');
        expect(detached.content).not.toContain('[MAP]');
        expect(detached.extensions).not.toHaveProperty('multihogDungeonMap');
        expect(lore.getMap(siteId)).toBeNull();
    });

    test('malformed or snapshot-shaped commands do not enter the recovery chain', () => {
        for (const command of [{ type: 'advance-time', minutes: Infinity }, { type: 'set-time', timeLabel: 'nonsense' },
            { type: 'set-time', timeLabel: '07:00 AM, Day 2', currentMemo: 'overwrite' }, { type: 'restore-book', book: {} },
            { type: 'map-transaction', transaction: {} }]) {
            expect(() => state.commitEvolutionSandbox(request(command), lore)).toThrow();
        }
        expect(state.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('06:00 AM');
    });

    test.each(['map-transaction', 'detach-map'])('acknowledged %s and memory recover together from a verified base plus redo', async type => {
        await maintainRecoveryBases(chats);
        const input = request(type === 'map-transaction' ? { type, transaction } : { type });
        const result = state.commitEvolutionSandbox(input, lore);
        const expected = state.getComponent('campaign', chat.chatId, 'map');
        const expectedEntry = lore.readEntries([siteId]);
        close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'deliberately corrupt primary');
        recoverUserStateDatabase({ root }); open();
        expect(lore.readEntries([siteId])).toEqual(expectedEntry);
        expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(expected);
        expect(state.commitEvolutionSandbox(input, lore)).toEqual(result);
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(state.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
});
