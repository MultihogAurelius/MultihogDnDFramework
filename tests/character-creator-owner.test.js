import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
let root, app, chats, state, lore;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'creator-owner-'));
    app = new AppStateRepository(root); lore = new LorebookRepository(root);
    chats = new ChatStateRepository({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }, { importExisting: false });
    state = new MultihogRepository(root);
});
afterEach(() => { state.close(); chats.close(); lore.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });
function request(values, overrides = {}) {
    return { scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: state.getComponent('global', 'current', 'global-config').revision,
        mutationId: crypto.randomUUID(), operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })), ...overrides };
}
test('draft and creation preferences commit atomically without changing campaign components', () => {
    const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Creator', mutationId: 'create' });
    const before = state.bootstrap(chat.chatId);
    const input = request({ characterCreatorDraft: { name: 'Sera', class: 'Mage' }, onboardingLevel: 7, onboardingGearTier: 'standard' });
    const saved = state.commitComponent(input);
    expect(saved.value).toMatchObject({ characterCreatorDraft: { name: 'Sera', class: 'Mage' }, onboardingLevel: 7, onboardingGearTier: 'standard' });
    expect(state.bootstrap(chat.chatId).campaign).toEqual(before.campaign);
    expect(state.commitComponent(input)).toMatchObject({ revision: saved.revision, idempotent: true });
});
test('invalid form field rolls back the whole global operation, including otherwise valid preferences', () => {
    const before = state.getComponent('global', 'current', 'global-config');
    expect(() => state.commitComponent(request({ onboardingLevel: 9, characterCreatorDraft: { nested: { unsafe: 'snapshot' } } })))
        .toThrow(expect.objectContaining({ code: 'INVALID_CHARACTER_CREATOR_CONFIGURATION' }));
    expect(state.getComponent('global', 'current', 'global-config')).toEqual(before);
});
test('preset writes preserve unknown extension metadata and stale editors cannot overwrite a newer catalog', () => {
    const stale = request({ characterCreatorPresets: [] });
    const presets = [{ id: crypto.randomUUID(), name: 'Hero', data: { name: 'Sera', level: '7' }, extensions: { custom: true } }];
    state.commitComponent(request({ characterCreatorPresets: presets }));
    expect(() => state.commitComponent(stale)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(state.getComponent('global', 'current', 'global-config').value.characterCreatorPresets).toEqual(presets);
});
test('duplicate names, duplicate IDs and oversized preset collections fail closed', () => {
    const row = { id: 'one', name: 'Hero', data: { name: 'Sera' } };
    for (const presets of [[row, { ...row, id: 'two', name: ' HERO ' }], [row, { ...row, name: 'Other' }],
        Array.from({ length: 33 }, (_, i) => ({ ...row, id: `${i}`, name: `${i}` }))]) {
        const before = state.getComponent('global', 'current', 'global-config');
        expect(() => state.commitComponent(request({ characterCreatorPresets: presets }))).toThrow(expect.objectContaining({ code: 'INVALID_CHARACTER_CREATOR_CONFIGURATION' }));
        expect(state.getComponent('global', 'current', 'global-config')).toEqual(before);
    }
});
test('Quick Start validates the owned genre, flags and bounded word preferences together', () => {
    const values = { onboardingGenre: 'scifi', onboardingPersonaWords: 'other', onboardingPersonaWordsCustom: '2500',
        onboardingSendStarterMessage: false, onboardingInstantActionRandomLevel: true };
    expect(state.commitComponent(request(values)).value).toMatchObject(values);
    for (const invalid of [{ onboardingGenre: 'unknown' }, { onboardingPersonaWords: 'unbounded' }, { onboardingPersonaWordsCustom: '5001' },
        { onboardingPersonaWordsCustom: '-1' }, { onboardingSendStarterMessage: 'false' }, { onboardingInstantActionRandomLevel: 1 },
        { onboardingCreatePersona: 'false' }, { onboardingCreateSillyTavernPersona: 1 }, { onboardingCustomInstructions: 'x'.repeat(64 * 1024 + 1) }]) {
        const before = state.getComponent('global', 'current', 'global-config');
        expect(() => state.commitComponent(request({ ...values, ...invalid }))).toThrow(expect.objectContaining({ code: 'INVALID_CHARACTER_CREATOR_CONFIGURATION' }));
        expect(state.getComponent('global', 'current', 'global-config')).toEqual(before);
    }
});
test('full-view preferences retain unrelated settings and reject unbounded or duplicate tags atomically', () => {
    state.commitComponent(request({ fullViewSections: ['SPELLS', 'INVENTORY'], onboardingLevel: 7 }));
    const before = state.getComponent('global', 'current', 'global-config');
    for (const fullViewSections of [['SPELLS', 'SPELLS'], Array.from({ length: 129 }, (_, i) => `TAG_${i}`), ['__proto__']]) {
        expect(() => state.commitComponent(request({ fullViewSections, onboardingLevel: 8 }))).toThrow(expect.objectContaining({ code: 'INVALID_SECTION_VIEW_PREFERENCE' }));
        expect(state.getComponent('global', 'current', 'global-config')).toEqual(before);
    }
});
