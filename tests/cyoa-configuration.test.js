import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { CYOA_DEFAULTS } from '../public/scripts/multihog/cyoa-configuration-contract.js';
let root, app, chats, state, lore, chat;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cyoa-owner-'));
    app = new AppStateRepository(root); lore = new LorebookRepository(root);
    chats = new ChatStateRepository({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }, { importExisting: false });
    state = new MultihogRepository(root);
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'CYOA', mutationId: 'create' });
});
afterEach(() => { state.close(); chats.close(); lore.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });
function input(operation, extra = {}) {
    return { chatId: chat.chatId, expectedChatRevision: chat.revision,
        expectedGlobalRevision: state.getComponent('global', 'current', 'global-config').revision,
        expectedCampaignRevision: state.getComponent('campaign', chat.chatId, 'campaign-config').revision,
        mutationId: crypto.randomUUID(), operation, ...extra };
}
const globalView = () => state.getComponent('global', 'current', 'global-config');
const campaignView = () => state.getComponent('campaign', chat.chatId, 'campaign-config');
test('no-chat CYOA behavior seeds new chats and appearance remains shared', () => {
    const operation = { type: 'settings', values: { buttonColor: '#112233', useXmlTag: false } };
    const request = { chatId: '', expectedGlobalRevision: globalView().revision, mutationId: crypto.randomUUID(), operation };
    const saved = state.commitCyoaConfiguration(request);
    expect(saved).toMatchObject({ chatId: '', chatRevision: 0, revisions: { 'global-config': request.expectedGlobalRevision + 1 } });
    expect(state.commitCyoaConfiguration(request)).toEqual(saved);
    expect(globalView().value).toMatchObject({ cyoaVisualConfig: { buttonColor: '#112233' }, narratorDefaults: { cyoaConfig: { useXmlTag: false } } });
    expect(campaignView().revision).toBe(0);
    const next = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'New CYOA', mutationId: 'new-cyoa' });
    expect(state.getStoredComponent('campaign', next.chatId, 'campaign-config').value).toEqual({ cyoaConfig: { useXmlTag: false } });
});

test('CYOA settings update only owning leaves and reset to sparse defaults without changing presets', () => {
    state.commitCyoaConfiguration(input({ type: 'preset-save', name: 'Arcane.1', slots: [{ type: 'trait', label: 'Mage', extensions: { source: 'custom' } }], overwrite: false }));
    const prior = campaignView();
    state.commitCyoaConfiguration(input({ type: 'settings', values: { buttonColor: '#112233', useButtonTags: false } }));
    expect(globalView().value.cyoaVisualConfig).toEqual({ buttonColor: '#112233' });
    expect(campaignView().value.cyoaConfig).toEqual({ ...prior.value.cyoaConfig, useButtonTags: false });
    expect(campaignView().value.cyoaConfig.presets['Arcane.1'][0].extensions).toEqual({ source: 'custom' });
    state.commitCyoaConfiguration(input({ type: 'settings', values: { buttonColor: CYOA_DEFAULTS.buttonColor, useButtonTags: true } }));
    expect(globalView().value.cyoaVisualConfig).toEqual({}); expect(campaignView().value.cyoaConfig.useButtonTags).toBeUndefined();
});
test('import collision allocation and deletion retry are idempotent, preserving complete slots', () => {
    const operation = { type: 'preset-import', name: 'Mage', slots: [{ type: 'custom', text: 'Cast', extra: { unknown: [1, 2] } }] };
    state.commitCyoaConfiguration(input(operation)); const request = input(operation);
    const result = state.commitCyoaConfiguration(request); expect(result.name).toBe('Mage (2)');
    expect(state.commitCyoaConfiguration(request)).toMatchObject(result);
    expect(Object.keys(campaignView().value.cyoaConfig.presets)).toEqual(['Mage', 'Mage (2)']);
    const deletion = input({ type: 'preset-delete', name: 'Mage (2)' }); state.commitCyoaConfiguration(deletion); state.commitCyoaConfiguration(deletion);
    expect(campaignView().value.cyoaConfig.presets).toEqual({ Mage: operation.slots });
});
test('stale chat/global/campaign contexts cannot overwrite newer state', () => {
    const request = input({ type: 'settings', values: { buttonOpacity: 0.5 } });
    state.commitCyoaConfiguration(input({ type: 'settings', values: { buttonColor: '#112233', useXmlTag: false } }));
    const before = state.bootstrap(chat.chatId);
    for (const extra of [{ expectedGlobalRevision: request.expectedGlobalRevision }, { expectedCampaignRevision: request.expectedCampaignRevision }, { expectedChatRevision: chat.revision + 1 }]) {
        expect(() => state.commitCyoaConfiguration(input(request.operation, extra))).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    }
    expect(state.bootstrap(chat.chatId)).toEqual(before);
});
test('invalid preset/settings payloads roll back everything and bounded catalogs refuse overflow', () => {
    for (const operation of [{ type: 'settings', values: { buttonOpacity: 0.5, useXmlTag: 'true' } },
        { type: 'settings', values: { presets: {} } }, { type: 'settings', values: { buttonColor: 'url(secret)' } },
        { type: 'preset-import', name: '__proto__', slots: [{ type: 'normal' }] },
        { type: 'preset-import', name: 'Large', slots: Array(33).fill({ type: 'normal' }) }]) {
        const before = state.bootstrap(chat.chatId);
        expect(() => state.commitCyoaConfiguration(input(operation))).toThrow(expect.objectContaining({ code: 'INVALID_CYOA_CONFIGURATION' }));
        expect(state.bootstrap(chat.chatId)).toEqual(before);
    }
    for (let i = 0; i < 32; i++) state.commitCyoaConfiguration(input({ type: 'preset-import', name: `P${i}`, slots: [{ type: 'normal' }] }));
    const before = campaignView();
    expect(() => state.commitCyoaConfiguration(input({ type: 'preset-import', name: 'Overflow', slots: [{ type: 'normal' }] }))).toThrow('32 records');
    expect(campaignView()).toEqual(before);
});
test('failure before commit rolls global and campaign together back; lost acknowledgement retries once after restart', () => {
    const request = input({ type: 'settings', values: { buttonOpacity: 0.5, useXmlTag: false } });
    const before = state.bootstrap(chat.chatId);
    state.testHooks.beforeCommit = () => { throw new Error('injected boundary'); };
    expect(() => state.commitCyoaConfiguration(request)).toThrow('injected boundary');
    expect(state.bootstrap(chat.chatId)).toEqual(before); delete state.testHooks.beforeCommit;
    state.testHooks.afterCommit = () => { throw new Error('lost acknowledgement'); };
    expect(() => state.commitCyoaConfiguration(request)).toThrow('lost acknowledgement');
    state.close(); state = new MultihogRepository(root);
    const saved = state.commitCyoaConfiguration(request);
    expect(saved.revisions).toEqual({ 'global-config': request.expectedGlobalRevision + 1, 'campaign-config': request.expectedCampaignRevision + 1 });
    expect(campaignView().value.cyoaConfig.useXmlTag).toBe(false); expect(globalView().value.cyoaVisualConfig.buttonOpacity).toBe(0.5);
});
test('generic writes cannot bypass preset limits or use unsafe path segments', () => {
    const before = campaignView();
    for (const operation of [{ type: 'set', path: 'cyoaConfig.presets', value: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`P${i}`, [{ type: 'normal' }]])) },
        { type: 'set', path: ['cyoaConfig', '__proto__', 'polluted'], value: true }]) {
        expect(() => state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config', expectedRevision: before.revision,
            mutationId: crypto.randomUUID(), operations: [operation] })).toThrow();
        expect(campaignView()).toEqual(before);
    }
});
