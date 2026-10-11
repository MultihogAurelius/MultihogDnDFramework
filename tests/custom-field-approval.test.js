import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

const field = { tag: 'CORRUPTION', label: 'Corruption', icon: '🩸',
    prompt: 'Track evil acts.\nFORMAT:\nCorruption: ((BAR)) value/100\nEXAMPLE:\nCorruption: ((BAR)) 20/100',
    template: 'Corruption: ((BAR)) 20/100' };
describe('atomic custom-field approval', () => {
    let root, directories, app, lore, chats, repo, chat;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-field-approval-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repo = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Field', mutationId: 'create' });
    });
    afterEach(() => { repo?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const request = () => ({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedGlobalRevision: 0,
        expectedCampaignRevision: 0, mutationId: 'approve', field });
    const modules = (operations, mutationId) => ({ chatId: chat.chatId, expectedChatRevision: chat.revision,
        expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
        expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision, mutationId, operations });
    const clearRequest = moduleIds => ({ chatId: chat.chatId, expectedChatRevision: chat.revision,
        expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
        expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision,
        expectedTrackerRevision: repo.getComponent('campaign', chat.chatId, 'tracker').revision, mutationId: 'clear', moduleIds });
    test('bulk clear commits catalogs, references and only selected memo blocks together', () => {
        const id = repo.commitCustomModules(modules([{ type: 'create', field, scope: 'chat', enabled: true }], 'module')).created[0].id;
        const memo = 'Preamble\n[CHARACTER]Name: Sera[/CHARACTER]\n[CORRUPTION]20[/CORRUPTION]\n[OTHER]Keep exactly[/OTHER]\nTail';
        repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'memo', operations: [{ type: 'set', path: 'currentMemo', value: memo }] });
        const input = clearRequest([id]), result = repo.clearCustomModules(input);
        expect(repo.clearCustomModules(input)).toEqual(result);
        expect(result.revisions.tracker).toBe(2);
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase).toEqual([]);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.setup.customFieldStates).toEqual({});
        expect(repo.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo)
            .toBe('Preamble\n[CHARACTER]Name: Sera[/CHARACTER]\n\n[OTHER]Keep exactly[/OTHER]\nTail');
    });
    test('bulk clear checks tracker revisions and rolls memo/history and catalogs back on failure', () => {
        const id = repo.commitCustomModules(modules([{ type: 'create', field, scope: 'chat', enabled: true }], 'module')).created[0].id;
        repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'memo', operations: [{ type: 'set', path: 'currentMemo', value: '[CORRUPTION]20[/CORRUPTION]' }] });
        const before = ['global-config', 'campaign-config', 'tracker'].map(component => repo.getComponent(component === 'global-config' ? 'global' : 'campaign', component === 'global-config' ? 'current' : chat.chatId, component));
        const history = repo.database.prepare('SELECT COUNT(*) AS n FROM campaign_history').get().n;
        expect(() => repo.clearCustomModules({ ...clearRequest([id]), expectedTrackerRevision: 0 }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => repo.clearCustomModules({ ...clearRequest([id]), expectedTrackerRevision: undefined }))
            .toThrow(expect.objectContaining({ status: 428 }));
        repo.testHooks.beforeCommit = () => { throw new Error('Injected failure'); };
        expect(() => repo.clearCustomModules(clearRequest([id]))).toThrow('Injected failure');
        delete repo.testHooks.beforeCommit;
        expect(['global-config', 'campaign-config', 'tracker'].map(component => repo.getComponent(component === 'global-config' ? 'global' : 'campaign', component === 'global-config' ? 'current' : chat.chatId, component))).toEqual(before);
        expect(repo.database.prepare('SELECT COUNT(*) AS n FROM campaign_history').get().n).toBe(history);
    });
    test('malformed memo blocks fail closed rather than rewriting unrelated memo text', () => {
        const id = repo.commitCustomModules(modules([{ type: 'create', field, scope: 'chat', enabled: true }], 'module')).created[0].id;
        repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'memo', operations: [{ type: 'set', path: 'currentMemo', value: '[CORRUPTION]Incomplete block\n[OTHER]Keep[/OTHER]' }] });
        const global = repo.getComponent('global', 'current', 'global-config');
        expect(() => repo.clearCustomModules(clearRequest([id]))).toThrow(expect.objectContaining({ code: 'INVALID_MEMO_STRUCTURE' }));
        expect(repo.getComponent('global', 'current', 'global-config')).toEqual(global);
    });
    test('acknowledged bulk clear survives primary corruption with its memo/history and receipt intact', async () => {
        const id = repo.commitCustomModules(modules([{ type: 'create', field, scope: 'chat', enabled: true }], 'module')).created[0].id;
        repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'memo', operations: [{ type: 'set', path: 'currentMemo', value: '[CORRUPTION]20[/CORRUPTION]\n[OTHER]Kept[/OTHER]' }] });
        await maintainRecoveryBases(chats);
        const input = clearRequest([id]), result = repo.clearCustomModules(input);
        repo.close(); repo = null; chats.close(); chats = null; lore.close(); lore = null; app.close(); app = null;
        fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'Damaged disposable bulk-clear fixture');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); repo = new MultihogRepository(root);
        expect(repo.clearCustomModules(input)).toEqual(result);
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase).toEqual([]);
        expect(repo.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toBe('\n[OTHER]Kept[/OTHER]');
        expect(repo.listTrackerHistory(chat.chatId).history.memoHistory.some(memo => memo.includes('[CORRUPTION]20[/CORRUPTION]'))).toBe(true);
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(repo.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
    test('manual module edits preserve UUIDs and atomically remap all campaign configuration references', () => {
        const create = modules([{ type: 'create', field: { ...field, prompt: '', template: '' }, scope: 'chat', enabled: true }], 'manual');
        const result = repo.commitCustomModules(create), id = result.created[0].id;
        expect(repo.commitCustomModules(create)).toEqual(result);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.blockOrder).toContain('CORRUPTION');
        repo.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: repo.getComponent('global', 'current', 'global-config').revision, mutationId: 'render-metadata', operations: [
                { type: 'set', path: 'displayGroups', value: [{ id: 'group', name: 'Details', members: ['CORRUPTION', 'OTHER'] }] },
                { type: 'set', path: 'categoryRenderOptions', value: { CORRUPTION: { color: '#abc' }, OTHER: { color: '#def' } } },
            ] });
        const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
        repo.commitComponent({ scope: 'campaign', scopeId: other.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'other-config', operations: [
                { type: 'set', path: 'setup', value: { version: 4, customFieldStates: { CORRUPTION: false, OTHER: true } } },
                { type: 'set', path: 'blockOrder', value: ['CHARACTER', 'CORRUPTION', 'OTHER'] },
                { type: 'set', path: 'modulePageSizes', value: { CORRUPTION: 7, OTHER: 9 } },
            ] });
        const input = modules([{ type: 'edit', moduleId: id, field: { ...field, tag: 'COURAGE', label: 'Courage' }, pageSize: 6 }], 'rename');
        const renamed = repo.commitCustomModules(input);
        expect(repo.commitCustomModules(input)).toEqual(renamed);
        expect(renamed.affectedCampaigns.map(row => row.chatId)).toContain(other.chatId);
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase.find(row => row.id === id).tag).toBe('COURAGE');
        const rendering = repo.getComponent('global', 'current', 'global-config').value;
        expect(rendering.displayGroups[0].members).toEqual(['COURAGE', 'OTHER']);
        expect(rendering.categoryRenderOptions).toEqual({ COURAGE: { color: '#abc' }, OTHER: { color: '#def' } });
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.setup.customFieldStates.COURAGE).toBe(true);
        expect(repo.getComponent('campaign', other.chatId, 'campaign-config').value).toMatchObject({
            setup: { customFieldStates: { COURAGE: false, OTHER: true } }, blockOrder: ['CHARACTER', 'COURAGE', 'OTHER'],
            modulePageSizes: { COURAGE: 7, OTHER: 9 },
        });
        const before = repo.getComponent('campaign', other.chatId, 'campaign-config');
        repo.testHooks.beforeCommit = () => { throw new Error('Injected failure'); };
        expect(() => repo.commitCustomModules(modules([{ type: 'delete', moduleId: id }], 'failed-delete'))).toThrow('Injected failure');
        delete repo.testHooks.beforeCommit;
        expect(repo.getComponent('campaign', other.chatId, 'campaign-config')).toEqual(before);
        repo.commitCustomModules(modules([{ type: 'delete', moduleId: id }], 'delete'));
        const remaining = repo.getComponent('campaign', other.chatId, 'campaign-config').value;
        expect(remaining.setup.customFieldStates).toEqual({ OTHER: true });
        expect(remaining.blockOrder).toEqual(['CHARACTER', 'OTHER']);
        expect(remaining.modulePageSizes).toEqual({ OTHER: 9 });
    });
    test('manual batches are strict and one duplicate rolls back every creation', () => {
        const operation = { type: 'create', field, scope: 'chat', enabled: true };
        expect(() => repo.commitCustomModules(modules([operation, operation], 'duplicate'))).toThrow('unused module tag');
        expect(repo.getComponent('global', 'current', 'global-config').revision).toBe(0);
        expect(() => repo.commitCustomModules(modules([{ ...operation, field: { ...field, id: 'forged' } }], 'forged'))).toThrow();
        expect(() => repo.commitCustomModules({ ...modules([operation], 'snapshot'), customFields: [] })).toThrow();
    });
    test('manual activation and scope use the same UUID without enabling another campaign', () => {
        const result = repo.commitCustomModules(modules([{ type: 'create', field, scope: 'chat', enabled: true }], 'create-module'));
        const moduleId = result.created[0].id;
        repo.commitCustomModules(modules([{ type: 'enabled', moduleId, enabled: false }], 'disable-module'));
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.setup.customFieldStates.CORRUPTION).toBe(false);
        repo.commitCustomModules(modules([{ type: 'scope', moduleId, scope: 'global' }], 'global-module'));
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase.find(row => row.id === moduleId))
            .toMatchObject({ scope: 'global', globalEnabled: false });
        const input = modules([{ type: 'enabled', moduleId, enabled: true }], 'enable-global');
        repo.commitCustomModules(input);
        expect(() => repo.commitCustomModules({ ...input, mutationId: 'stale-module' }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        repo.commitCustomModules(modules([{ type: 'scope', moduleId, scope: 'chat' }], 'chat-module'));
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.setup.customFieldStates.CORRUPTION).toBe(true);
        const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
        expect(repo.getComponent('campaign', other.chatId, 'campaign-config').value.setup?.customFieldStates?.CORRUPTION).not.toBe(true);
        expect(repo.getComponent('global', 'current', 'global-config').value.trackerModuleDatabase.find(row => row.id === moduleId).scope).toBe('chat');
    });
    test('obsolete setup bypass writes are rejected by field ownership', () => {
        expect(() => repo.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: 0, mutationId: 'bypass', operations: [{ type: 'set', path: 'chatSetupLinkEnabled', value: false }] }))
            .toThrow(expect.objectContaining({ code: 'FIELD_AUTHORITY_MISMATCH' }));
        expect(repo.getComponent('global', 'current', 'global-config').revision).toBe(0);
    });
    test('commits catalog and scope together and retries without allocating a second identity', () => {
        const input = request(), result = repo.approveCustomField(input);
        expect(repo.approveCustomField(input)).toEqual(result);
        expect(result.fieldId).toMatch(/^[0-9a-f-]{36}$/);
        const global = repo.getComponent('global', 'current', 'global-config');
        const campaign = repo.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(global.value.customFields.find(row => row.tag === field.tag)).toMatchObject({ id: result.fieldId, scope: 'chat' });
        expect(global.value.trackerModuleDatabase.find(row => row.tag === field.tag)).toHaveProperty('id', result.fieldId);
        expect(campaign.value.setup.customFieldStates.CORRUPTION).toBe(true);
        const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
        expect(repo.getComponent('campaign', other.chatId, 'campaign-config').value.setup?.customFieldStates?.CORRUPTION).not.toBe(true);
        expect(() => repo.approveCustomField({ ...input, mutationId: 'stale' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });
    test('invalid fields and failure before commit leave both authorities unchanged', () => {
        const global = repo.getComponent('global', 'current', 'global-config'), campaign = repo.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(() => repo.approveCustomField({ ...request(), field: { ...field, tag: 'PARTY' } })).toThrow();
        expect(() => repo.approveCustomField({ ...request(), field: { ...field, id: 'browser-id' } })).toThrow();
        repo.testHooks.beforeCommit = () => { throw new Error('Injected failure'); };
        expect(() => repo.approveCustomField(request())).toThrow('Injected failure');
        delete repo.testHooks.beforeCommit;
        expect(repo.getComponent('global', 'current', 'global-config')).toEqual(global);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config')).toEqual(campaign);
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
    test('global approval without a chat creates no campaign association', () => {
        const result = repo.approveCustomField({ chatId: '', expectedGlobalRevision: 0, mutationId: 'global-field', field });
        expect(repo.getComponent('global', 'current', 'global-config').value.customFields.find(row => row.id === result.fieldId))
            .toMatchObject({ scope: 'global', globalEnabled: true });
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(0);
    });
});
