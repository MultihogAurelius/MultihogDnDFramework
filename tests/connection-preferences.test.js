import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { readConnectionCatalog } from '../src/multihog/connection-catalog.js';
import { copiedConnectionPreferences, CONNECTION_PREFERENCE_FIELDS } from '../public/scripts/multihog/connection-preferences-contract.js';
import { componentKeys } from '../public/scripts/multihog/schema-registry.js';
let root, app, chats, state, lore, chat, directories;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'connections-owner-')); app = new AppStateRepository(root); lore = new LorebookRepository(root);
    directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds'), openAI_Settings: path.join(root, 'OpenAI Settings') };
    chats = new ChatStateRepository(directories, { importExisting: false }); state = new MultihogRepository(root);
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Connections', mutationId: 'create' });
});
afterEach(() => { state.close(); chats.close(); lore.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });
const current = () => state.getComponent('global', 'current', 'global-config');
const request = values => ({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: current().revision,
    mutationId: crypto.randomUUID(), operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
test('the catalog returns selectable profile metadata and preset names without configuration or secret bodies', () => {
    fs.mkdirSync(directories.openAI_Settings, { recursive: true });
    fs.writeFileSync(path.join(directories.openAI_Settings, 'Careful.json'), JSON.stringify({ api_key_openai: 'PRESET_SECRET_SENTINEL' }));
    fs.writeFileSync(path.join(directories.openAI_Settings, 'Ignored.txt'), 'not a preset');
    fs.mkdirSync(path.join(directories.openAI_Settings, 'NotAFile.json'));
    for (const id of ['user-visible', 'st-agent-internal']) state.saveGenerationProfile({ id, name: id, provider: 'openai', config: { model: 'PRIVATE_MODEL_SENTINEL' }, secretRefs: {}, expectedRevision: 0, mutationId: id });
    const before = state.bootstrap(chat.chatId), catalog = readConnectionCatalog(state, directories);
    expect(catalog).toEqual({ profiles: [{ id: 'user-visible', name: 'user-visible', revision: 1 }], completionPresets: ['Careful'] });
    expect(JSON.stringify(catalog)).not.toMatch(/SENTINEL|secretRefs|config|provider/);
    expect(state.bootstrap(chat.chatId)).toEqual(before);
});
test('Apply to All writes only target connection identifiers in one revision and leaves Combat/campaign state unchanged', () => {
    expect(CONNECTION_PREFERENCE_FIELDS.every(key => componentKeys('global-config').includes(key))).toBe(true);
    state.commitComponent(request({ connectionSource: 'profile', connectionProfileId: 'saved-id', completionPresetId: 'Careful', combatConnectionProfileId: 'combat-keep' }));
    const before = state.bootstrap(chat.chatId), copied = copiedConnectionPreferences(current().value, 'state_tracker');
    expect(Object.keys(copied.values)).toHaveLength(27); const input = request(copied.values), result = state.commitComponent(input);
    expect(result.revision).toBe(input.expectedRevision + 1); expect(state.commitComponent(input).revision).toBe(result.revision);
    expect(current().value).toMatchObject({ routerConnectionProfileId: 'saved-id', characterCreationCompletionPresetId: 'Careful', combatConnectionProfileId: 'combat-keep' });
    expect(state.bootstrap(chat.chatId).campaign).toEqual(before.campaign);
});
test('unsupported modes and unbounded identifiers reject the entire write rather than accepting unrelated changes', () => {
    const before = current();
    for (const values of [{ connectionSource: 'ollama' }, { combatProfileAutoSwitch: 'true' }, { connectionProfileId: 'x'.repeat(161) }, { routerCompletionPresetId: 'x'.repeat(257) }, { worldConnectionProfileId: { id: 'snapshot' } }]) {
        expect(() => state.commitComponent(request({ debugMode: true, ...values }))).toThrow(expect.objectContaining({ code: 'INVALID_CONNECTION_PREFERENCE' }));
        expect(current()).toEqual(before);
    }
});
test('faults roll back all copied choices and lost acknowledgements retry once after restart', () => {
    state.commitComponent(request({ connectionSource: 'profile', connectionProfileId: 'saved' }));
    const input = request(copiedConnectionPreferences(current().value, 'state_tracker').values), before = current();
    state.testHooks.beforeCommit = () => { throw new Error('injected'); };
    expect(() => state.commitComponent(input)).toThrow('injected'); expect(current()).toEqual(before); delete state.testHooks.beforeCommit;
    state.testHooks.afterCommit = () => { throw new Error('lost acknowledgement'); };
    expect(() => state.commitComponent(input)).toThrow('lost acknowledgement'); state.close(); state = new MultihogRepository(root);
    const result = state.commitComponent(input); expect(result.revision).toBe(input.expectedRevision + 1);
    expect(() => state.commitComponent({ ...input, mutationId: crypto.randomUUID() })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
});
