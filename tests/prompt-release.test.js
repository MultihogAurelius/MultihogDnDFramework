import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, test, expect } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { promptReleaseManifest } from '../src/multihog/prompt-release.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

let root, app, chats, state, chat, dirs;
function open() { app = new AppStateRepository(root); chats = new ChatStateRepository(dirs, { reconcileProjections: false }); state = new MultihogRepository(root); }
function close() { state?.close(); chats?.close(); app?.close(); }
function write(component, value) {
    const scope = component === 'global-config' ? 'global' : 'campaign', scopeId = scope === 'global' ? 'current' : chat.chatId;
    return state.commitComponent({ scope, scopeId, component, expectedRevision: state.getComponent(scope, scopeId, component).revision,
        mutationId: crypto.randomUUID(), operations: Object.entries(value).map(([path, value]) => ({ type: 'set', path, value })) });
}
function request(categories = [], chatId = chat.chatId, mutationId = crypto.randomUUID()) {
    const view = state.inspectPromptRelease({ chatId });
    return { chatId, expectedChatRevision: view.chatRevision, expectedRevisions: view.expectedRevisions,
        fingerprint: view.release.fingerprint, mutationId, categories };
}
function resetRequest(preset) { const { categories, ...input } = request(); return { ...input, preset }; }
function queueNarrator() {
    const profile = state.saveGenerationProfile({ name: 'Local fixture', provider: 'custom',
        config: { model: 'fixture', endpoint: 'http://127.0.0.1:8080/v1/chat/completions' },
        expectedRevision: 0, mutationId: 'local-profile' });
    const lore = new LorebookRepository(root, { worldsDirectory: dirs.worlds });
    try {
        return chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            profileId: profile.id, mutationId: 'queued-turn', userMessage: { is_user: true, mes: 'Proceed.' } });
    } finally { lore.close(); }
}
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-release-'));
    dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    open(); chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Release', mutationId: 'create', messages: [] });
    write('global-config', { worldProgressionSystemPrompt: 'CUSTOM WORLD', mapUpdaterSystemPrompt: 'CUSTOM UPDATER', autoResetPromptsOnUpdate: false });
    write('campaign-config', { systemPromptTemplate: 'CUSTOM TRACKER', userPromptSuffix: 'CUSTOM SUFFIX', stockPrompts: { HP: 'CUSTOM STOCK' } });
    write('tracker', { currentMemo: 'PRESERVE MEMO' });
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

test('metadata inspection is compact, read-only and contains no prompt or campaign bodies', () => {
    const before = state.bootstrap(chat.chatId), result = state.inspectPromptRelease({ chatId: chat.chatId });
    expect(result.release).toEqual(promptReleaseManifest()); expect(result.changedCategories).toHaveLength(5);
    expect(JSON.stringify(result)).not.toMatch(/CUSTOM|PRESERVE MEMO/); expect(state.bootstrap(chat.chatId)).toEqual(before);
});
test('keeping custom acknowledges the release without rewriting either prompt authority', () => {
    const before = state.bootstrap(chat.chatId), input = request(), result = state.commitPromptRelease(input);
    expect(result.categories).toEqual([]); expect(state.commitPromptRelease(input)).toEqual(result);
    const after = state.bootstrap(chat.chatId);
    expect(after.campaign).toEqual(before.campaign); expect(after.global.value.worldProgressionSystemPrompt).toBe('CUSTOM WORLD');
    expect(after.global.value.promptDefaultsRelease).toEqual(promptReleaseManifest());
});

test('Keep Custom acknowledges once even if a turn starts while the dialog is open', () => {
    const keep = request();
    const replace = request(['lorebook']);
    queueNarrator();

    expect(() => state.commitPromptRelease(replace)).toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
    const before = state.bootstrap(chat.chatId);
    expect(state.commitPromptRelease(keep)).toMatchObject({ ok: true, categories: [] });
    expect(state.bootstrap(chat.chatId).campaign).toEqual(before.campaign);
    const context = state.claimNextJob({ kinds: ['pre-prompt-context'] });
    state.completePrePromptContextJob({ jobId: context.id, leaseToken: context.leaseToken });
    const snapshot = state.claimNextJob({ kinds: ['prompt-snapshot'] });
    expect(state.completePromptSnapshotJob({ jobId: snapshot.id, leaseToken: snapshot.leaseToken }).snapshot).toHaveProperty('checksum');
    state.close();
    state = new MultihogRepository(root);
    expect(state.inspectPromptRelease({ chatId: chat.chatId })).toMatchObject({ acknowledgedFingerprint: keep.fingerprint, changedCategories: [] });
});

test('Keep Custom does not hide a prior generation input change', () => {
    queueNarrator();
    write('global-config', { worldProgressionSystemPrompt: 'Changed since the turn was queued' });
    expect(state.commitPromptRelease(request())).toMatchObject({ ok: true, categories: [] });
    const context = state.claimNextJob({ kinds: ['pre-prompt-context'] });
    expect(() => state.completePrePromptContextJob({ jobId: context.id, leaseToken: context.leaseToken }))
        .toThrow(expect.objectContaining({ code: 'GENERATION_INPUT_REVISION_CONFLICT' }));
});
test('selective reset is sparse, preserves unrelated state and atomically acknowledges', () => {
    const before = state.bootstrap(chat.chatId);
    state.commitPromptRelease({ ...request(['tracker']), autoUpdate: true });
    const after = state.bootstrap(chat.chatId);
    expect(after.campaign['campaign-config'].value).not.toHaveProperty('systemPromptTemplate');
    expect(after.campaign['campaign-config'].value).not.toHaveProperty('stockPrompts');
    expect(after.global.value.worldProgressionSystemPrompt).toBe('CUSTOM WORLD');
    expect(after.global.value.autoResetPromptsOnUpdate).toBe(true); expect(after.campaign.tracker).toEqual(before.campaign.tracker);
});
test('world reset resets all six prompts identically in automatic and explicit paths', () => {
    state.commitPromptRelease(request(['world'])); const global = state.bootstrap(chat.chatId).global.value;
    expect(global).not.toHaveProperty('worldProgressionSystemPrompt'); expect(global).not.toHaveProperty('mapUpdaterSystemPrompt');
    expect(state.bootstrap(chat.chatId).campaign['campaign-config'].value.systemPromptTemplate).toBe('CUSTOM TRACKER');
});
test('Main reset preserves non-prompt CYOA preferences and resets custom slots without touching story data', () => {
    write('global-config', { customSysprompt: true, cyoaVisualConfig: { buttonColor: '#abcdef' } });
    const customSlot = { type: 'custom', text: 'CUSTOM', id: 'custom', prompt: 'CUSTOM' };
    write('campaign-config', { cyoaConfig: { enabled: false, slots: [customSlot], useCustomPrompt: true, customPromptText: 'CUSTOM' } });
    const before = state.bootstrap(chat.chatId).campaign.tracker;
    state.commitPromptRelease(request(['sysprompt'])); const after = state.bootstrap(chat.chatId);
    expect(after.global.value.customSysprompt).not.toBe(true);
    expect(after.global.value.cyoaVisualConfig).toEqual({ buttonColor: '#abcdef' });
    expect(after.campaign['campaign-config'].value.cyoaConfig).not.toHaveProperty('buttonColor');
    expect(after.campaign['campaign-config'].value.cyoaConfig).toMatchObject({ enabled: false, useCustomPrompt: false, customPromptText: '' });
    expect(after.campaign['campaign-config'].value.cyoaConfig.slots).not.toContainEqual(customSlot);
    expect(after.campaign.tracker).toEqual(before);
});
test('section and Lore resets preserve module enable choices and custom modules while rebuilding stock instructions', () => {
    for (const operation of [{ type: 'stock-set', id: 'npc', field: 'enabled', value: false },
        { type: 'stock-set', id: 'npc', field: 'instruction', value: 'OLD NPC' }, { type: 'custom-create' },
        { type: 'custom-set', id: 'NEW_TAG', field: 'instruction', value: 'PRESERVE CUSTOM' }]) state.commitLoreDefinition({
            operation, expectedRevision: state.getComponent('global', 'current', 'global-config').revision, mutationId: crypto.randomUUID() });
    write('global-config', { npcCoreSections: [{ id: 'old', name: 'OLD SECTIONS' }] });
    state.commitPromptRelease(request(['sections', 'lorebook']));
    const global = state.bootstrap(chat.chatId).global.value;
    expect(global.routerModules.npc.enabled).toBe(false); expect(global.routerModules.npc.instruction).not.toBe('OLD NPC');
    expect(global.routerCustomTags[0].instruction).toBe('PRESERVE CUSTOM'); expect(global.npcCoreSections).toBeUndefined();
});
test('release preparation never clones unrelated global payloads and guards the NPC tracker dependency', () => {
    const input = request(['lorebook']); write('tracker', { npcRelationshipMax: 250 });
    expect(() => state.commitPromptRelease(input)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    const current = request(['tracker']), original = state.getStoredComponent;
    state.getStoredComponent = function (...args) {
        const result = original.apply(this, args);
        if (args[2] === 'global-config') Object.defineProperty(result.value, 'gameCartridges', { enumerable: true,
            get() { throw new Error('Unrelated cartridge payload was accessed'); } });
        return result;
    };
    try { expect(state.commitPromptRelease(current).ok).toBe(true); } finally { state.getStoredComponent = original; }
});
test('a stale global, campaign, scheduler, release or chat revision fails without writes', () => {
    for (const component of ['global-config', 'campaign-config', 'scheduler']) {
        const input = request(['world']); write(component, component === 'global-config' ? { fontSize: 15 } : component === 'scheduler' ? { use24hTime: true } : { routerLookback: 31 });
        const before = state.bootstrap(chat.chatId);
        expect(() => state.commitPromptRelease(input)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(state.bootstrap(chat.chatId)).toEqual(before);
    }
    expect(() => state.commitPromptRelease({ ...request(), fingerprint: 'stale' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(() => state.commitPromptRelease({ ...request(['world']), expectedChatRevision: 999 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
});
test('precommit fault rolls back resets and acknowledgement together; exact retry succeeds', () => {
    const input = request(['tracker', 'world']), before = state.bootstrap(chat.chatId);
    state.testHooks = { beforeCommit() { throw new Error('release rollback'); } };
    expect(() => state.commitPromptRelease(input)).toThrow('release rollback'); expect(state.bootstrap(chat.chatId)).toEqual(before);
    state.testHooks = {}; expect(state.commitPromptRelease(input).ok).toBe(true);
});
test('lost acknowledgement survives restart, and mutation ID reuse cannot select different categories', () => {
    const input = request(['tracker', 'world']); state.testHooks = { afterCommit() { throw new Error('lost release ack'); } };
    expect(() => state.commitPromptRelease(input)).toThrow('lost release ack'); state.close(); state = new MultihogRepository(root);
    expect(state.commitPromptRelease(input).ok).toBe(true);
    expect(() => state.commitPromptRelease({ ...input, categories: [] })).toThrow(expect.objectContaining({ code: 'MUTATION_ID_REUSED' }));
});
test('global-only acknowledgement needs no campaign and rejects campaign prompt resets', () => {
    expect(state.commitPromptRelease(request([], '')).ok).toBe(true);
    expect(() => state.commitPromptRelease(request(['tracker'], ''))).toThrow(expect.objectContaining({ code: 'CAMPAIGN_REQUIRED' }));
});
test('invalid categories, duplicate categories, unrevisioned requests and incoming snapshots reject', () => {
    for (const input of [{ ...request(), categories: ['unknown'] }, { ...request(), categories: ['world', 'world'] },
        { ...request(), prompts: { body: 'forged' } }]) expect(() => state.commitPromptRelease(input)).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => state.commitPromptRelease({ categories: [] })).toThrow(expect.objectContaining({ status: 428 }));
});
test('verified-base recovery replays acknowledged resets and the exact receipt', async () => {
    await maintainRecoveryBases(chats); const input = request(['tracker', 'world']), result = state.commitPromptRelease(input);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupted disposable release database');
    recoverUserStateDatabase(dirs); open(); expect(state.commitPromptRelease(input)).toEqual(result);
    expect(state.bootstrap(chat.chatId).global.value).not.toHaveProperty('worldProgressionSystemPrompt');
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});
test.each(['core', 'stock', 'agent', 'all'])('manual %s reset never acknowledges a release or changes unrelated prompts', preset => {
    write('global-config', { lastSeenPromptDefaultsFingerprint: 'UNACKNOWLEDGED RELEASE', lastResetVersion: 'old',
        customSysprompt: true, routerSystemPromptTemplate: 'CUSTOM AGENT', mapArchitectSystemPrompt: 'PRESERVE ARCHITECT' });
    write('campaign-config', { blockOrder: ['CUSTOM', 'HP'], modules: { HP: false }, cyoaConfig: { customPromptText: 'PRESERVE CHOICES' } });
    const before = state.bootstrap(chat.chatId), input = resetRequest(preset), result = state.resetPrompts(input), after = state.bootstrap(chat.chatId);
    expect(state.resetPrompts(input)).toEqual(result); expect(result).toMatchObject({ ok: true, preset });
    expect(after.global.value.lastSeenPromptDefaultsFingerprint).toBe('UNACKNOWLEDGED RELEASE');
    expect(after.global.value.lastResetVersion).toBe('old'); expect(after.global.value.customSysprompt).toBe(true);
    expect(after.global.value.mapArchitectSystemPrompt).toBe('PRESERVE ARCHITECT');
    expect(after.campaign.tracker).toEqual(before.campaign.tracker);
    expect(after.campaign['campaign-config'].value.cyoaConfig).toEqual({ customPromptText: 'PRESERVE CHOICES' });
    if (['core', 'all'].includes(preset)) expect(after.campaign['campaign-config'].value.systemPromptTemplate).toBeUndefined();
    else expect(after.campaign['campaign-config'].value.systemPromptTemplate).toBe('CUSTOM TRACKER');
    if (['stock', 'all'].includes(preset)) expect(after.campaign['campaign-config'].value.blockOrder).toBeUndefined();
    else expect(after.campaign['campaign-config'].value.blockOrder).toEqual(['CUSTOM', 'HP']);
    if (['agent', 'all'].includes(preset)) expect(after.global.value.routerSystemPromptTemplate).toBeUndefined();
    else expect(after.global.value.routerSystemPromptTemplate).toBe('CUSTOM AGENT');
});
test('manual composite reset rolls back both authorities, then survives acknowledgement loss and restart', () => {
    const input = resetRequest('all'), before = state.bootstrap(chat.chatId);
    state.testHooks = { beforeCommit() { throw new Error('manual reset rollback'); } };
    expect(() => state.resetPrompts(input)).toThrow('manual reset rollback'); expect(state.bootstrap(chat.chatId)).toEqual(before);
    state.testHooks = { afterCommit() { throw new Error('manual reset lost ack'); } };
    expect(() => state.resetPrompts(input)).toThrow('manual reset lost ack'); state.close(); state = new MultihogRepository(root);
    expect(state.resetPrompts(input).ok).toBe(true);
    expect(() => state.resetPrompts({ ...input, preset: 'core' })).toThrow(expect.objectContaining({ code: 'MUTATION_ID_REUSED' }));
    expect(() => state.resetPrompts({ ...resetRequest('core'), categories: [] })).toThrow(expect.objectContaining({ status: 400 }));
});
test('verified-base replay restores a manual reset without acknowledging the pending release', async () => {
    write('global-config', { lastSeenPromptDefaultsFingerprint: 'PENDING RELEASE' });
    await maintainRecoveryBases(chats); const input = resetRequest('all'), result = state.resetPrompts(input);
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupted disposable manual reset database'); recoverUserStateDatabase(dirs); open();
    expect(state.resetPrompts(input)).toEqual(result); const after = state.bootstrap(chat.chatId);
    expect(after.global.value.lastSeenPromptDefaultsFingerprint).toBe('PENDING RELEASE');
    expect(after.campaign['campaign-config'].value.systemPromptTemplate).toBeUndefined();
    expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});
