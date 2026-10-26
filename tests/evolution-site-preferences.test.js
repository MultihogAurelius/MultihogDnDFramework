import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('scoped Evolution site preferences', () => {
    let root, app, chats, lore, state, chat, siteId, foreignId;
    function mapped(name, scopeId, label) {
        const result = lore.replaceBook(name, { entries: { 0: { comment: label, extensions: { rpgCategory: 'LOC' },
            content: '[MAP]\n' + JSON.stringify({ version: 3, site: label, kind: 'SETTLEMENT',
                areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', connections: [], geometry: ['Secret MAP geometry.'] }], assets: [] }) + '\n[/MAP]' } } }, { scopeId });
        return result.data.entries[0].extensions.multihogStableId;
    }
    const view = () => state.inspectEvolutionSites({ chatId: chat.chatId });
    function request(operations, mutationId = 'site-edit') {
        const current = view(); return { chatId: chat.chatId, scopeId: current.scopeId, expectedRevisions: current.revisions,
            inspectionToken: current.token, mutationId, operations };
    }
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-site-preferences-'));
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }, { reconcileProjections: false });
        state = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Scene', mutationId: 'chat',
            messages: [{ is_user: false, mes: '(Location: Ward :: Square)' }] });
        siteId = mapped('Mutable title', chat.chatId, 'Ward'); foreignId = mapped('Other campaign', 'foreign', 'Faraway');
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'map', expectedRevision: 0, mutationId: 'seed-map',
            operations: [{ type: 'set', path: 'dungeonMapRevealAll', value: true }] });
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'scheduler', expectedRevision: 0, mutationId: 'seed-clock',
            operations: [{ type: 'set', path: 'mapEvolutionLastFiredBySite', value: { [siteId]: 'Day 1, 01:00' } }] });
    });
    afterEach(() => { state?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(root, { recursive: true, force: true }); });
    test('inspection is consistent, scoped metadata only and performs no writes', () => {
        const before = state.bootstrap(chat.chatId), book = lore.getBook('Mutable title'), current = view();
        expect(current.sites).toEqual([{ id: siteId, label: 'Ward', current: true, bookRevision: 1 }]);
        expect(current.token).toMatch(/^[a-f0-9]{64}$/); expect(current.revisions).toMatchObject({ map: 1, scheduler: 1 });
        expect(JSON.stringify(current)).not.toMatch(/Secret MAP geometry|Faraway|dungeonMapRevealAll/);
        expect(state.bootstrap(chat.chatId)).toEqual(before); expect(lore.getBook('Mutable title')).toEqual(book);
    });
    test('next-tick intent accepts midnight without falsifying a last-fired stamp and clears explicitly', () => {
        const before = state.bootstrap(chat.chatId).campaign.scheduler.value.mapEvolutionLastFiredBySite;
        const input = request([{ type: 'next-tick', minutes: 0 }]);
        const result = state.commitEvolutionSitePreferences(input);
        expect(result.inspection.nextDueBySite).toEqual({ [siteId]: 0 });
        expect(state.commitEvolutionSitePreferences(input)).toEqual(result);
        expect(state.bootstrap(chat.chatId).campaign.scheduler.value.mapEvolutionLastFiredBySite).toEqual(before);
        state.commitEvolutionSitePreferences(request([{ type: 'next-tick', minutes: -1 }], 'clear-due'));
        expect(view().nextDueBySite).toEqual({});
    });
    test('never-tick sites are not overridden and mixed policy intents fail atomically', () => {
        state.commitEvolutionSitePreferences(request([{ type: 'interval', id: siteId, hours: 0 }], 'never'));
        const before = view();
        expect(() => state.commitEvolutionSitePreferences(request([{ type: 'next-tick', minutes: 1 }], 'due')))
            .toThrow(expect.objectContaining({ code: 'NO_ELIGIBLE_SITES' }));
        expect(() => state.commitEvolutionSitePreferences(request([{ type: 'select', ids: [] }, { type: 'next-tick', minutes: 1 }], 'mixed')))
            .toThrow(expect.objectContaining({ status: 400 }));
        expect(view()).toEqual(before);
    });
    test('next-tick lost acknowledgement retries exactly after restart and never changes Last Evolved', () => {
        const input = request([{ type: 'next-tick', minutes: 15 }]);
        state.testHooks = { afterCommit() { throw new Error('lost due acknowledgement'); } };
        expect(() => state.commitEvolutionSitePreferences(input)).toThrow('lost due acknowledgement');
        state.close(); state = new MultihogRepository(root);
        expect(state.commitEvolutionSitePreferences(input).inspection.nextDueBySite).toEqual({ [siteId]: 15 });
        expect(state.bootstrap(chat.chatId).campaign.scheduler.value.mapEvolutionLastFiredBySite).toEqual({ [siteId]: 'Day 1, 01:00' });
    });
    test('selection and interval edits commit together and preserve unrelated state, bodies and clocks', () => {
        const book = lore.getBook('Mutable title');
        const result = state.commitEvolutionSitePreferences(request([{ type: 'select', ids: [siteId] }, { type: 'interval', id: siteId, hours: 0 }]));
        expect(result).toMatchObject({ ok: true, componentRevisions: { map: 2, scheduler: 2 } });
        expect(result.inspection.selectedIds).toEqual([siteId]); expect(result.inspection.intervals).toEqual({ [siteId]: 0 });
        const current = state.bootstrap(chat.chatId).campaign;
        expect(current.map.value).toMatchObject({ dungeonMapRevealAll: true, mapEvolutionSelectedSiteIds: [siteId] });
        expect(current.scheduler.value.mapEvolutionLastFiredBySite).toEqual({ [siteId]: 'Day 1, 01:00' });
        expect(lore.getBook('Mutable title')).toEqual(book);
        state.commitEvolutionSitePreferences(request([{ type: 'interval', id: siteId, hours: null }], 'inherit'));
        expect(view().intervals).toEqual({});
    });
    test('one invalid or foreign target rolls back every operation', () => {
        const before = state.bootstrap(chat.chatId);
        expect(() => state.commitEvolutionSitePreferences(request([{ type: 'select', ids: [siteId] }, { type: 'interval', id: foreignId, hours: 4 }])))
            .toThrow(expect.objectContaining({ code: 'ENTRY_SCOPE_CONFLICT' }));
        expect(state.bootstrap(chat.chatId)).toEqual(before);
    });
    test('stale component, map-book or chat/scope inspection fails closed without rebasing', () => {
        const stale = request([{ type: 'select', ids: [siteId] }]);
        state.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 0, mutationId: 'change-cadence',
            operations: [{ type: 'set', path: 'mapEvolutionIntervalHours', value: 12 }] });
        expect(() => state.commitEvolutionSitePreferences(stale)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const staleBook = request([{ type: 'select', ids: [siteId] }], 'stale-book');
        state.database.prepare('UPDATE lorebooks SET revision = revision + 1 WHERE name = ?').run('Mutable title');
        expect(() => state.commitEvolutionSitePreferences(staleBook)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(view().selectedIds).toEqual([]);
    });
    test('exact receipt retry survives restart and rejects mutation ID reuse', () => {
        const input = request([{ type: 'select', ids: [siteId] }]), result = state.commitEvolutionSitePreferences(input);
        state.close(); state = new MultihogRepository(root);
        expect(state.commitEvolutionSitePreferences(input)).toEqual(result);
        expect(() => state.commitEvolutionSitePreferences({ ...input, operations: [{ type: 'select', ids: [] }] }))
            .toThrow(expect.objectContaining({ code: 'MUTATION_ID_REUSED' }));
        expect(view().revisions.map).toBe(2);
    });
    test('injected precommit failure rolls back both components and leaves the request retryable', () => {
        const input = request([{ type: 'select', ids: [siteId] }, { type: 'interval', id: siteId, hours: 12 }]);
        const before = view(); state.testHooks = { beforeCommit() { throw new Error('site rollback'); } };
        expect(() => state.commitEvolutionSitePreferences(input)).toThrow('site rollback'); expect(view()).toEqual(before);
        state.testHooks = {}; expect(state.commitEvolutionSitePreferences(input).ok).toBe(true);
    });
    test('a lost acknowledgement after SQLite commit retries from the receipt without applying twice', () => {
        const input = request([{ type: 'select', ids: [siteId] }, { type: 'interval', id: siteId, hours: 12 }]);
        state.testHooks = { afterCommit() { throw new Error('lost site acknowledgement'); } };
        expect(() => state.commitEvolutionSitePreferences(input)).toThrow('lost site acknowledgement');
        state.close(); state = new MultihogRepository(root);
        const result = state.commitEvolutionSitePreferences(input);
        expect(result.inspection).toMatchObject({ selectedIds: [siteId], intervals: { [siteId]: 12 }, revisions: { map: 2, scheduler: 2 } });
        expect(state.commitEvolutionSitePreferences(input)).toEqual(result);
    });
    test('verified-base recovery replays acknowledged preferences, revisions and their exact retry receipt', async () => {
        await maintainRecoveryBases(chats);
        const input = request([{ type: 'select', ids: [siteId] }, { type: 'interval', id: siteId, hours: 12 }]);
        const result = state.commitEvolutionSitePreferences(input);
        state.close(); chats.close(); lore.close(); app.close();
        fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupted disposable Evolution preference database');
        const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(root);
        expect(state.commitEvolutionSitePreferences(input)).toEqual(result);
        expect(view()).toEqual(result.inspection);
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(state.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
    test('requires explicit revisions and rejects duplicate IDs, unknown fields and out-of-range hours', () => {
        expect(() => state.commitEvolutionSitePreferences({ chatId: chat.chatId })).toThrow(expect.objectContaining({ status: 428 }));
        for (const operations of [[{ type: 'select', ids: [siteId, siteId] }], [{ type: 'interval', id: siteId, hours: 169 }],
            [{ type: 'interval', id: siteId, hours: 1, body: 'forged' }], [{ type: 'select', ids: ['Ward'] }]]) {
            expect(() => state.commitEvolutionSitePreferences(request(operations))).toThrow(expect.objectContaining({ status: 400 }));
        }
        expect(() => state.inspectEvolutionSites({ chatId: 'missing' })).toThrow(expect.objectContaining({ status: 404 }));
    });
    test('verified-base recovery retains acknowledged next-tick intent and exact receipt', async () => {
        await maintainRecoveryBases(chats);
        const input = request([{ type: 'next-tick', minutes: 0 }]);
        const result = state.commitEvolutionSitePreferences(input);
        state.close(); chats.close(); lore.close(); app.close();
        fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupted disposable next-due database');
        const dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        recoverUserStateDatabase(dirs);
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository(dirs, { reconcileProjections: false }); state = new MultihogRepository(root);
        expect(state.commitEvolutionSitePreferences(input)).toEqual(result);
        expect(view().nextDueBySite).toEqual({ [siteId]: 0 });
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
});
