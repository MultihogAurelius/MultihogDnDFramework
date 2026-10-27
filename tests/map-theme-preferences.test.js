import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { normalizeMapTheme } from '../public/scripts/extensions/multihog/src/state/map-themes.js';
let root, app, chats, state, lore, chat;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-owner-')); app = new AppStateRepository(root); lore = new LorebookRepository(root);
    chats = new ChatStateRepository({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }, { importExisting: false });
    state = new MultihogRepository(root); chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Theme', mutationId: 'create' });
});
afterEach(() => { state.close(); chats.close(); lore.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });
const current = () => state.getComponent('global', 'current', 'global-config');
const input = (operation, extra = {}) => ({ expectedGlobalRevision: current().revision, mutationId: crypto.randomUUID(), operation, ...extra });
test('theme presets persist through restart, load and delete without modifying campaigns', () => {
    const campaign = state.bootstrap(chat.chatId).campaign;
    state.commitMapTheme(input({ type: 'patch', values: { accent: '#112233' } }));
    expect(current().value.activeMapThemePresetId).toBe('');
    state.commitMapTheme(input({ type: 'save', name: 'Night.1', overwrite: false }));
    state.close(); state = new MultihogRepository(root);
    expect(current().value.savedMapThemePresets['Night.1'].accent).toBe('#112233');
    state.commitMapTheme(input({ type: 'load', presetId: 'factory:ember' })); expect(current().value.mapTheme.accent).toBeUndefined();
    state.commitMapTheme(input({ type: 'load', presetId: 'user:Night.1' })); expect(current().value.mapTheme.accent).toBe('#112233');
    state.commitMapTheme(input({ type: 'delete', name: 'Night.1' }));
    expect(current().value.savedMapThemePresets).toEqual({}); expect(current().value.activeMapThemePresetId).toBe('');
    expect(state.bootstrap(chat.chatId).campaign).toEqual(campaign);
});
test('image bytes/reference commit atomically, deduplicate and survive normalization/preset loading', () => {
    const request = input({ type: 'patch', values: { backgroundImage: 'data:image/png;base64,AQID' } });
    state.testHooks.beforeCommit = () => { throw new Error('injected'); };
    expect(() => state.commitMapTheme(request)).toThrow('injected');
    expect(state.database.prepare('SELECT COUNT(*) n FROM multihog_image_media').get().n).toBe(0); expect(current().revision).toBe(request.expectedGlobalRevision);
    delete state.testHooks.beforeCommit; state.commitMapTheme(request);
    const reference = current().value.mapTheme.backgroundImage;
    expect(reference).toMatch(/^\/api\/multihog\/images\/media\/[a-f0-9]{64}$/);
    expect(normalizeMapTheme(current().value.mapTheme).backgroundImage).toBe(reference);
    state.commitMapTheme(input({ type: 'save', name: 'Image', overwrite: false }));
    state.commitMapTheme(input({ type: 'patch', values: { backgroundImage: 'data:image/png;base64,AQID' } }));
    state.commitMapTheme(input({ type: 'load', presetId: 'user:Image' }));
    expect(current().value.mapTheme.backgroundImage).toBe(reference);
    expect(state.database.prepare('SELECT COUNT(*) n FROM multihog_image_media').get().n).toBe(1);
});
test('lost acknowledgement retries once after restart and stale reviews cannot replace later themes', () => {
    const request = input({ type: 'patch', values: { frame: '#abcdef' } });
    state.testHooks.afterCommit = () => { throw new Error('lost acknowledgement'); };
    expect(() => state.commitMapTheme(request)).toThrow('lost acknowledgement'); state.close(); state = new MultihogRepository(root);
    const result = state.commitMapTheme(request); expect(result.revisions['global-config']).toBe(request.expectedGlobalRevision + 1);
    const before = current(); expect(() => state.commitMapTheme({ ...request, mutationId: crypto.randomUUID() })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(current()).toEqual(before);
});
test('case-insensitive preset replacement is explicit and keeps the selected identity consistent', () => {
    state.commitMapTheme(input({ type: 'save', name: 'Night', overwrite: false }));
    const before = current(); expect(() => state.commitMapTheme(input({ type: 'save', name: 'NIGHT', overwrite: false }))).toThrow('already exists');
    expect(current()).toEqual(before);
    state.commitMapTheme(input({ type: 'save', name: 'NIGHT', overwrite: true }));
    expect(Object.keys(current().value.savedMapThemePresets)).toEqual(['NIGHT']); expect(current().value.activeMapThemePresetId).toBe('user:NIGHT');
});
test('invalid fields, missing images and generic preset overflows roll back without orphan media', () => {
    for (const operation of [{ type: 'patch', values: { accent: 'red' } }, { type: 'patch', values: { backgroundImageStrength: -1 } },
        { type: 'patch', values: { backgroundImage: 'javascript:alert(1)' } }, { type: 'save', name: '__proto__', overwrite: false },
        { type: 'patch', values: { backgroundImage: `/api/multihog/images/media/${'a'.repeat(64)}` } }, { type: 'load', presetId: 'user:Missing' }]) {
        const before = current(); expect(() => state.commitMapTheme(input(operation))).toThrow(); expect(current()).toEqual(before);
    }
    const before = current();
    expect(() => state.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: before.revision,
        mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: 'mapTheme', value: { backgroundImage: 'data:image/png;base64,AQID' } },
            { type: 'set', path: 'savedMapThemePresets', value: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`P${i}`, {}])) }] }))
        .toThrow(expect.objectContaining({ code: 'INVALID_MAP_THEME' }));
    expect(current()).toEqual(before); expect(state.database.prepare('SELECT COUNT(*) n FROM multihog_image_media').get().n).toBe(0);
});
