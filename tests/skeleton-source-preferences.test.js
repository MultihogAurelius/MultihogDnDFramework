import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, afterEach, describe, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('inspected immutable-book Skeleton sources', () => {
    let root, app, chats, lore, state, chat, sourceId, foreignId, seedId;
    const directories = () => ({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') });
    function open() { app = new AppStateRepository(root); lore = new LorebookRepository(root); chats = new ChatStateRepository(directories(), { reconcileProjections: false }); state = new MultihogRepository(root); }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function book(name, scopeId, seed = false) {
        lore.replaceBook(name, { entries: { 0: { comment: 'Canon', content: 'PRIVATE BODY', extensions: { rpgSkeleton: seed, rpgCategory: 'LOC' } } } }, { scopeId });
        return Number(state.database.prepare('SELECT id FROM lorebooks WHERE name = ?').get(name).id);
    }
    const view = () => state.inspectSkeletonSources({ chatId: chat.chatId });
    function request(operations, mutationId = 'source-edit') {
        const current = view(); return { chatId: chat.chatId, scopeId: current.scopeId, mapRevision: current.mapRevision,
            configRevision: current.configRevision, inspectionToken: current.token, mutationId, operations };
    }
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'skeleton-source-preferences-')); open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Sources', mutationId: 'chat' });
        sourceId = book('Mutable source label', chat.chatId); foreignId = book('Foreign label', 'foreign'); seedId = book('Seeds only', chat.chatId, true);
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'map', expectedRevision: 0, mutationId: 'other-map', operations: [{ type: 'set', path: 'dungeonMapRevealAll', value: true }] });
    });
    afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });
    test('inspection reads only ordinary scoped book metadata and performs no writes', () => {
        const before = state.bootstrap(chat.chatId), inspected = view();
        expect(inspected.books).toEqual([{ id: sourceId, name: 'Mutable source label', revision: 1 }]);
        expect(inspected.policy).toEqual({ useExisting: true, useLorebooks: false, lorebookOnly: false });
        expect(inspected.selectionValid).toBe(true); expect(JSON.stringify(inspected)).not.toMatch(/PRIVATE BODY|Foreign label|Seeds only|dungeonMapRevealAll/);
        expect(state.bootstrap(chat.chatId)).toEqual(before);
    });
    test('selection and policies commit atomically as owning map leaves with compact receipts', () => {
        const input = request([{ type: 'select', bookIds: [sourceId] }, { type: 'policy', key: 'useLorebooks', value: true }, { type: 'policy', key: 'lorebookOnly', value: true }]);
        const result = state.commitSkeletonSources(input);
        expect(result.inspection).toMatchObject({ selectedBookIds: [sourceId], mapRevision: 2, policy: { useLorebooks: true, lorebookOnly: true } });
        expect(result.inspection.books).toBeUndefined(); expect(JSON.stringify(result)).not.toContain('Mutable source label');
        expect(JSON.stringify(result).length).toBeLessThan(1200);
        expect(state.getComponent('campaign', chat.chatId, 'map').value).toMatchObject({ dungeonMapRevealAll: true, worldProgressionSkeletonLorebookFilter: [sourceId] });
        expect(lore.getBook('Mutable source label').entries[0].content).toBe('PRIVATE BODY');
        expect(state.commitSkeletonSources(input)).toEqual(result);
    });
    test('foreign and seed-only source IDs reject the entire transaction', () => {
        for (const id of [foreignId, seedId]) {
            const before = view(); expect(() => state.commitSkeletonSources(request([{ type: 'policy', key: 'useLorebooks', value: true }, { type: 'select', bookIds: [id] }])))
                .toThrow(expect.objectContaining({ code: 'WORLD_SKELETON_SOURCE_CONFLICT' })); expect(view()).toEqual(before);
        }
    });
    test('disabling lorebook sources clears the dependent only-mode atomically and rejects impossible policy combinations', () => {
        expect(() => state.commitSkeletonSources(request([{ type: 'policy', key: 'lorebookOnly', value: true }])))
            .toThrow(expect.objectContaining({ code: 'WORLD_SKELETON_SOURCE_REQUIRED' }));
        state.commitSkeletonSources(request([{ type: 'policy', key: 'useLorebooks', value: true }, { type: 'policy', key: 'lorebookOnly', value: true }], 'enable-only'));
        const before = view(); state.commitSkeletonSources(request([{ type: 'policy', key: 'useLorebooks', value: false }], 'disable-only'));
        expect(view()).toMatchObject({ mapRevision: before.mapRevision + 1, policy: { useLorebooks: false, lorebookOnly: false } });
    });
    test('stale map, book metadata and associations fail closed', () => {
        const input = request([{ type: 'select', bookIds: [sourceId] }]);
        state.database.prepare('UPDATE lorebooks SET name = ?, revision = revision + 1 WHERE id = ?').run('Renamed source', sourceId);
        expect(() => state.commitSkeletonSources(input)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const fresh = request([{ type: 'select', bookIds: [sourceId] }], 'renamed'); state.commitSkeletonSources(fresh);
        expect(view().selectedBookIds).toEqual([sourceId]); expect(view().books[0].name).toBe('Renamed source');
        const stale = request([{ type: 'policy', key: 'useExisting', value: false }], 'association');
        state.database.prepare('DELETE FROM scope_books WHERE scope_id = ? AND lorebook_id = ?').run(chat.chatId, sourceId);
        expect(() => state.commitSkeletonSources(stale)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });
    test('invalid old choices remain untouched until explicitly reselected; no name migration is inferred', () => {
        const value = state.getComponent('campaign', chat.chatId, 'map').value;
        value.worldProgressionSkeletonLorebookFilter = ['Mutable source label']; const payload = JSON.stringify(value);
        state.database.prepare(`UPDATE multihog_components SET payload = ?, checksum = ? WHERE scope_id = ? AND component_name = 'map'`)
            .run(payload, crypto.createHash('sha256').update(payload).digest('hex'), chat.chatId);
        expect(view()).toMatchObject({ selectionValid: false, selectedBookIds: [] });
        expect(state.getComponent('campaign', chat.chatId, 'map').value.worldProgressionSkeletonLorebookFilter).toEqual(['Mutable source label']);
        state.commitSkeletonSources(request([{ type: 'select', bookIds: [] }])); expect(view().selectionValid).toBe(true);
    });
    test('precommit failure rolls back all leaves and postcommit acknowledgement loss retries exactly once', () => {
        const input = request([{ type: 'select', bookIds: [sourceId] }, { type: 'policy', key: 'useExisting', value: false }]);
        const before = view(); state.testHooks.beforeCommit = () => { throw new Error('source rollback'); };
        expect(() => state.commitSkeletonSources(input)).toThrow('source rollback'); expect(view()).toEqual(before);
        delete state.testHooks.beforeCommit; state.testHooks.afterCommit = () => { throw new Error('lost source acknowledgement'); };
        expect(() => state.commitSkeletonSources(input)).toThrow('lost source acknowledgement');
        state.close(); state = new MultihogRepository(root); const result = state.commitSkeletonSources(input);
        expect(result.inspection.mapRevision).toBe(2); expect(state.commitSkeletonSources(input)).toEqual(result);
        expect(() => state.commitSkeletonSources({ ...input, operations: [{ type: 'select', bookIds: [] }] })).toThrow(expect.objectContaining({ code: 'MUTATION_ID_REUSED' }));
    });
    test('verified-base corruption recovery restores the acknowledged choices and retry receipt', async () => {
        await maintainRecoveryBases(chats); const input = request([{ type: 'select', bookIds: [sourceId] }]); const result = state.commitSkeletonSources(input);
        close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable source preferences');
        recoverUserStateDatabase(directories()); open(); expect(state.commitSkeletonSources(input)).toEqual(result);
        expect(view().selectedBookIds).toEqual([sourceId]); expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
    test('requires the inspected contract and rejects malformed, duplicate and generic snapshot writes', () => {
        expect(() => state.commitSkeletonSources({ chatId: chat.chatId })).toThrow(expect.objectContaining({ status: 428 }));
        for (const operations of [[{ type: 'select', bookIds: ['Mutable source label'] }], [{ type: 'select', bookIds: [sourceId, sourceId] }],
            [{ type: 'policy', key: 'other', value: true }], [{ type: 'policy', key: 'useExisting', value: 'true' }]]) {
            expect(() => state.commitSkeletonSources(request(operations))).toThrow(expect.objectContaining({ status: 400 }));
        }
        expect(() => state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'map', expectedRevision: 1, mutationId: 'old-client', operations: [{ type: 'set', path: 'worldProgressionSkeletonUseLorebooks', value: true }] }))
            .toThrow(expect.objectContaining({ code: 'SKELETON_SOURCE_INTENT_REQUIRED', status: 410 }));
    });
});
