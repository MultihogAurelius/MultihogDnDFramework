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
import { readNativeGenerationProfile } from '../src/multihog/native-profile-capture.js';
import { composeManualTrackerPlan } from '../src/multihog/manual-tracker-plan.js';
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

test('relationship mode and literal instruction commit together while invalid payloads roll back unrelated fields', () => {
    const before = current();
    for (const invalid of [{ npcRelationshipUpdateMode: 'unknown' }, { npcRelationshipStateTrackerPrompt: {} },
        { npcRelationshipStateTrackerPrompt: 'x'.repeat(256 * 1024 + 1) }]) {
        expect(() => state.commitComponent(request({ debugMode: true, ...invalid }))).toThrow(expect.objectContaining({ code: 'INVALID_RELATIONSHIP_PREFERENCES' }));
        expect(current()).toEqual(before);
    }
    const values = { npcRelationshipUpdateMode: 'regex', npcRelationshipStateTrackerPrompt: 'Literal {{max}} <instruction>\nKeep spacing.' };
    const input = request(values), result = state.commitComponent(input);
    expect(result.value).toMatchObject(values); expect(result.revision).toBe(before.revision + 1);
    expect(state.commitComponent(input)).toMatchObject({ revision: result.revision, value: result.value, idempotent: true });
    const committed = current();
    const failing = request({ npcRelationshipUpdateMode: 'state_tracker', npcRelationshipStateTrackerPrompt: '' });
    state.testHooks.beforeCommit = () => { throw new Error('Relationship fault'); };
    expect(() => state.commitComponent(failing)).toThrow('Relationship fault'); expect(current()).toEqual(committed);
    delete state.testHooks.beforeCommit;
});

test('manual Tracker lore is selected only by the active immutable campaign scope, never a book-name filter', () => {
    const create = (scopeId, book, label, content) => lore.commitEntries({ scopeId, mutationId: crypto.randomUUID(),
        operations: [{ op: 'create', book, category: 'NPC', label, content }] }).created[0].id;
    const active = create(chat.chatId, 'Renamed mixed records', 'Active', 'ACTIVE_SENTINEL');
    const pinned = create(chat.chatId, 'Another human title', 'Pinned', 'PINNED_SENTINEL');
    create(chat.chatId, 'Renamed mixed records', 'Archived', 'ARCHIVED_SENTINEL');
    const foreign = create('other-scope', 'Other campaign records', 'Foreign', 'FOREIGN_SENTINEL');
    lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: 0, mutationId: 'scope-active',
        state: { activeRouterKeys: [active, foreign], pinnedRouterKeys: [pinned], keywordActivatedKeys: [active] } });
    expect(composeManualTrackerPlan(state.database, chat.chatId, { mode: 'update' }).lore).toBe('');
    state.commitComponent(request({ ctxWorldInfo: true }));
    const frozen = composeManualTrackerPlan(state.database, chat.chatId, { mode: 'update' });
    expect(frozen.lore).toContain('ACTIVE_SENTINEL'); expect(frozen.lore).toContain('PINNED_SENTINEL');
    expect(frozen.lore).not.toMatch(/ARCHIVED_SENTINEL|FOREIGN_SENTINEL/);
    expect(frozen.lore.match(/ACTIVE_SENTINEL/g)).toHaveLength(1);
    state.commitComponent(request({ ctxWorldInfo: false }));
    expect(composeManualTrackerPlan(state.database, chat.chatId, { mode: 'update' }).lore).toBe('');
    expect(frozen.lore).toContain('ACTIVE_SENTINEL');
});

test('stale clients cannot save the retired book-name filter or partially apply an unrelated field', () => {
    const before = current(); expect(componentKeys('global-config')).not.toContain('lorebookFilter');
    expect(() => state.commitComponent(request({ lorebookFilter: ['Unused'], debugMode: true })))
        .toThrow(expect.objectContaining({ code: 'FIELD_AUTHORITY_MISMATCH' }));
    expect(current()).toEqual(before);
});

test('history arrays and UI cursors cannot be written into campaign components', () => {
    const before = state.getComponent('campaign', chat.chatId, 'tracker');
    for (const [path, value] of [['historyIndex', 0], ['memoHistory', ['Snapshot']], ['dungeonMapHistory', [null]]]) {
        expect(() => state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: before.revision, mutationId: crypto.randomUUID(), operations: [
                { type: 'set', path: 'currentMemo', value: 'Must roll back' }, { type: 'set', path, value },
            ] })).toThrow(expect.objectContaining({ code: 'FIELD_AUTHORITY_MISMATCH' }));
        expect(state.getComponent('campaign', chat.chatId, 'tracker')).toEqual(before);
    }
});

const nativeValue = () => ({ main_api: 'openai', oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'test-model',
    reasoning_effort: 'high', openrouter_providers: ['fixture'], openrouter_allow_fallbacks: false }, api_key_openai: 'SECRET_SENTINEL', unrelated: 'UNRELATED_SENTINEL' });
function writeNative(value = nativeValue()) {
    const old = app.getDocument('native-settings', 'current');
    return app.commitDocument({ type: 'native-settings', key: 'current', value, expectedRevision: old?.revision || 0, mutationId: crypto.randomUUID() });
}
test('native profile capture verifies acknowledged settings, preserves routing, and omits unrelated data and secrets', () => {
    const doc = writeNative(), before = app.getDocument('native-settings', 'current');
    const captured = readNativeGenerationProfile(state, { expectedRevision: doc.revision });
    expect(captured).toMatchObject({ nativeSettingsRevision: doc.revision, provider: 'openrouter', config: { model: 'test-model',
        reasoning: { effort: 'high' }, provider: { order: ['fixture'], allow_fallbacks: false } }, secretRefs: { apiKey: 'api_key_openrouter' } });
    expect(JSON.stringify(captured)).not.toMatch(/SENTINEL/); expect(app.getDocument('native-settings', 'current')).toEqual(before);
    expect(() => readNativeGenerationProfile(state, {})).toThrow(expect.objectContaining({ code: 'REVISION_CONTRACT_REQUIRED' }));
    expect(() => readNativeGenerationProfile(state, { expectedRevision: doc.revision + 1 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
});

test('captured profile save rejects intervening native changes but exact acknowledged retries survive native changes and restart', () => {
    const doc = writeNative(), capture = readNativeGenerationProfile(state, { expectedRevision: doc.revision });
    const input = { ...capture, id: 'captured', name: 'Captured', expectedRevision: 0, mutationId: 'capture-save' };
    state.testHooks.afterCommit = () => { throw Error('lost ack'); };
    expect(() => state.saveGenerationProfile(input)).toThrow('lost ack'); state.close(); state = new MultihogRepository(root);
    const changed = nativeValue(); changed.oai_settings.openrouter_model = 'different'; writeNative(changed);
    expect(state.saveGenerationProfile(input).revision).toBe(1);
    expect(() => state.saveGenerationProfile({ ...input, id: 'stale', mutationId: 'stale-capture' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(state.listGenerationProfiles().map(p => p.id)).toEqual(['captured']);
});

test('corrupt, unsupported or substituted native captures fail closed without storing profiles', () => {
    let doc = writeNative({ main_api: 'textgenerationwebui' });
    expect(() => readNativeGenerationProfile(state, { expectedRevision: doc.revision })).toThrow(expect.objectContaining({ code: 'GENERATION_PROFILE_UNAVAILABLE' }));
    doc = writeNative(); const capture = readNativeGenerationProfile(state, { expectedRevision: doc.revision });
    expect(() => state.saveGenerationProfile({ ...capture, config: { model: 'substituted' }, id: 'invalid', name: 'Invalid', expectedRevision: 0,
        mutationId: 'mismatch' })).toThrow(expect.objectContaining({ code: 'NATIVE_PROFILE_MISMATCH' }));
    state.database.prepare("UPDATE documents SET checksum = 'corrupt' WHERE document_type = 'native-settings'").run();
    expect(() => readNativeGenerationProfile(state, { expectedRevision: doc.revision })).toThrow(expect.objectContaining({ code: 'COMPONENT_CORRUPT' }));
    expect(state.listGenerationProfiles()).toEqual([]);
});

test('native capture refuses authenticated endpoint URLs before exposing profile data to the browser', () => {
    for (const custom_url of ['https://name:SECRET_SENTINEL@example.test/v1', 'https://example.test/v1?api_key=SECRET_SENTINEL']) {
        const doc = writeNative({ main_api: 'openai', oai_settings: { chat_completion_source: 'custom', custom_model: 'test', custom_url } });
        let failure; try { readNativeGenerationProfile(state, { expectedRevision: doc.revision }); } catch (error) { failure = error; }
        expect(failure).toMatchObject({ code: 'SECRET_VALUE_REJECTED', status: 400 });
        expect(JSON.stringify({ error: failure.message, details: failure.details })).not.toContain('SECRET_SENTINEL');
    }
});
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
