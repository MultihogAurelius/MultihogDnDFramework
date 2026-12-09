import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { parseGeneratedGameSystem } from '../src/multihog/game-system-generation.js';
import { resolvePromptSettings } from '../public/scripts/multihog/managed-main.js';

const gm = '<gm_section tag="fuel">You narrate fuel use for {{user}}.</gm_section>';
const tracker = '<tracker_module tag="FUEL" label="Fuel" icon="⛽">You track fuel.\n[FUEL]20/100[/FUEL]</tracker_module>';
const meta = '<meta name="Fuel" needs_tracker="true" driver_time="true" effect_owner="tracker"/>';
const fixtureSectionId = 'b9e64d03-d94d-47cf-b090-94f7a76b30cc';

describe('server-owned Game Systems Wizard', () => {
    let directories, app, chats, lore, repository, chat, profile, active;
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'game-system-generation-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root); lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); repository = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'narrator', name: 'Wizard', mutationId: 'chat', messages: [
            { is_user: false, mes: 'First committed scene.' }, { is_user: true, mes: 'Latest committed request.' },
        ] });
        profile = repository.saveGenerationProfile({ name: 'Wizard', provider: 'openrouter', config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
        const result = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'entries', operations: [
            { op: 'create', book: 'World', category: 'WORLD', label: 'Active', content: 'Active world rules.' },
            { op: 'create', book: 'World', category: 'WORLD', label: 'Inactive', content: 'Inactive private body.' },
        ] }); active = result.created[0].id;
        lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: lore.getScopeState(chat.chatId).revision, mutationId: 'activate', state: { activeRouterKeys: [active] } });
        repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'memo', operations: [{ type: 'set', path: 'currentMemo', value: '[CHARACTER]Fuel: 20[/CHARACTER]' }] });
        configure({ gameSystemWizardInjectLore: true, gameSystemWizardInjectMemo: true, gameSystemWizardLookback: 1,
            gameSystemWizardSystemPrompt: 'Custom architect instructions.' });
        repository.commitControlRoom(control([{ type: 'unlock', tag: 'resting', id: fixtureSectionId }], { mutationId: 'fixture-unlock' }));
        repository.commitControlRoom(control([{ type: 'edit', id: fixtureSectionId, tag: 'resting', content: 'Committed section.', description: '' }], { mutationId: 'fixture-section' }));
    });
    afterEach(() => { repository?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function configure(values) {
        const revision = repository.getComponent('global', 'current', 'global-config').revision;
        repository.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: revision, mutationId: `config-${revision}`,
            operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
    }
    function request(intent = { kind: 'game-system', mode: 'draft', description: 'Fuel mechanic.' }) {
        return { callerId: 'game-system-preview', purpose: 'Game Systems Wizard', scope: 'campaign', chatId: chat.chatId, expectedChatRevision: chat.revision,
            profileId: profile.id, expectedProfileRevision: profile.revision, expectedGlobalRevision: repository.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: repository.getComponent('campaign', chat.chatId, 'campaign-config').revision,
            expectedTrackerRevision: 1, intent, mutationId: `preview-${intent.mode}` };
    }
    test.each(['draft', 'gm', 'tracker', 'both', 'iterate'])('%s freezes committed context, preserves instructions and never includes inactive bodies', mode => {
        const intent = { kind: 'game-system', mode, description: 'Fuel mechanic.', gmTag: 'fuel', trackerTag: 'FUEL', effectOwner: 'gm', drivers: { time: true },
            ...(mode === 'iterate' ? { gmContent: 'Unsaved review draft.', trackerContent: 'Unsaved tracker draft.', iterationFeedback: 'Make recovery slower.' } : {}) };
        const queued = repository.queueUtilityRun(request(intent)); const run = repository.getUtilityRun(queued.runId);
        expect(run.messages[0].content).toContain('Custom architect instructions.');
        expect(run.messages[0].content).toContain('Sustenance');
        expect(run.messages[1].content).toContain('Latest committed request.');
        expect(run.messages[1].content).not.toContain('First committed scene.');
        expect(run.messages[1].content).toContain('Active world rules.');
        expect(run.messages[1].content).not.toContain('Inactive private body.');
        expect(run.messages[1].content).toContain('Fuel: 20');
        expect(run.inputRevisions.wizardLoreEntries).toEqual([{ id: active, revision: 1 }]);
        expect(run.policy).toMatchObject({ resultContract: 'game-system-v1', macroExpansion: 'literal' });
        if (mode === 'iterate') expect(run.messages[1].content).toContain('Unsaved review draft.');
    });
    test('section edit reads committed target by ID; forged prompt bodies and missing targets fail before queue', () => {
        const input = request({ kind: 'game-system', mode: 'section-edit', description: 'Slower recovery.', targetId: fixtureSectionId, gmTag: 'resting' });
        expect(repository.getUtilityRun(repository.queueUtilityRun(input).runId).messages[1].content).toContain('Committed section.');
        for (const overrides of [{ intent: { ...input.intent, targetId: 'missing' } }, { intent: { ...input.intent, gmContent: 'Forged current section' } },
            { messages: [{ role: 'user', content: 'Forged prompt' }] }, { expectedGlobalRevision: 99 }, { expectedTrackerRevision: 99 }]) {
            expect(() => repository.queueUtilityRun({ ...input, ...overrides, mutationId: 'invalid' })).toThrow();
        }
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_utility_runs').get().n).toBe(1);
    });
    test('queues portable Wizard output with the campaign PC name', () => {
        const tracker = repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: 1, mutationId: 'player-card',
            operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera', bio: 'A traveler.' } }] });
        const queued = repository.queueUtilityRun({ ...request(), expectedTrackerRevision: tracker.revision });
        expect(repository.getUtilityRun(queued.runId).policy).toMatchObject({
            outputCleanup: 'template-persona', templatePersonaNames: ['Sera'],
        });
    });
    test('section creation can run globally without a loaded campaign; no campaign bodies are injected', () => {
        const input = { ...request({ kind: 'game-system', mode: 'section-create', description: 'Add fuel.' }), scope: 'global', chatId: undefined, expectedChatRevision: undefined, expectedTrackerRevision: undefined };
        const run = repository.getUtilityRun(repository.queueUtilityRun(input).runId);
        expect(run.messages[1].content).not.toContain('Latest committed request.');
        expect(run.messages[1].content).not.toContain('Active world rules.');
    });
    test('retired raw Wizard caller cannot use a legacy fallback', () => {
        expect(() => repository.queueUtilityRun({ ...request(), callerId: 'game-systems-wizard', intent: undefined, messages: [{ role: 'user', content: 'Browser prompt' }] }))
            .toThrow(expect.objectContaining({ code: 'INVALID_GAME_SYSTEM_INTENT' }));
    });
    test.each([
        ['draft', meta + gm + tracker, { name: 'Fuel', trackerTag: 'FUEL' }],
        ['gm', gm, { gmContent: '<fuel>\nYou narrate fuel use for {{user}}.\n</fuel>' }],
        ['tracker', tracker, { attrs: { tag: 'FUEL' } }],
        ['both', gm + tracker, { trackerContent: expect.stringContaining('[FUEL]') }],
        ['iterate', gm + tracker, { trackerLabel: 'Fuel' }],
        ['section-create', '<fuel>You narrate fuel.</fuel>', { section: '<fuel>You narrate fuel.</fuel>' }],
        ['section-edit', '<fuel>You narrate fuel.</fuel>', { section: '<fuel>\nYou narrate fuel.\n</fuel>' }],
    ])('%s validates a complete preview', (mode, content, expected) => {
        expect(parseGeneratedGameSystem(content, { mode, gmTag: 'fuel', trackerTag: 'FUEL', includeTracker: true })).toMatchObject(expected);
    });
    test.each(['', gm.slice(0, -5), 'Explanation\n' + gm, gm + gm, '```xml\n' + gm + '\n```', gm.replace('fuel', 'other'), '<gm_section tag="fuel"></gm_section>', gm + '<script>bad</script>'])('rejects incomplete, duplicate or mismatched AI blocks', content => {
        expect(() => parseGeneratedGameSystem(content, { mode: 'gm', gmTag: 'fuel' })).toThrow(expect.objectContaining({ code: 'INVALID_GAME_SYSTEM_OUTPUT' }));
    });
    test('durable execution returns a validated preview without applying configuration', async () => {
        const input = request({ kind: 'game-system', mode: 'both', description: 'Fuel mechanic.', gmTag: 'fuel', trackerTag: 'FUEL' });
        const queued = repository.queueUtilityRun(input); const revision = input.expectedGlobalRevision;
        repository.close(); repository = new MultihogRepository(directories.root);
        const provider = { async *dispatch() { yield { type: 'delta', text: gm }; yield { type: 'delta', text: tracker }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(repository, { chats, directories, provider, readSecret: () => 'secret', pollIntervalMs: 1000000 });
        coordinator.runOnce(); await coordinator.waitForIdle(); coordinator.stop();
        expect(repository.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { gameSystem: { trackerLabel: 'Fuel' } } });
        expect(repository.getComponent('global', 'current', 'global-config').revision).toBe(revision);
        expect(repository.getComponent('campaign', chat.chatId, 'tracker').revision).toBe(1);
    });

    function approvedDraft(overrides = {}) {
        return { name: 'Reputation', icon: '✨', includeGm: true, gmTag: 'reputation', gmContent: 'You narrate reputation.',
            includeTracker: true, trackerTag: 'REPUTATION', trackerLabel: 'Reputation', trackerIcon: '✨',
            trackerContent: 'You track reputation.\n[REPUTATION]\nStanding: 10/100\n[/REPUTATION]',
            driverTime: false, driverGmAnnotation: true, driverStatedFact: false, effectOwner: 'tracker', saveMode: 'apply', description: 'Faction standing.', ...overrides };
    }
    function approval(draft = approvedDraft(), overrides = {}) {
        return { chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedGlobalRevision: repository.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: repository.getComponent('campaign', chat.chatId, 'campaign-config').revision,
            draft, mutationId: 'approve-system', ...overrides };
    }
    test('approval commits UUID catalog definitions and activation together, leaving other campaigns inactive', () => {
        const result = repository.approveGameSystem(approval());
        expect(result.systemId).toMatch(/^[0-9a-f-]{36}$/);
        const global = repository.getComponent('global', 'current', 'global-config');
        const campaign = repository.getComponent('campaign', chat.chatId, 'campaign-config');
        const system = global.value.gameSystemDatabase.find(item => item.id === result.systemId);
        expect(global.value.trackerModuleDatabase.find(item => item.tag === system.customFieldTag).id)
            .toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
        expect(system).toMatchObject({ customFieldTag: 'REPUTATION', scope: 'chat' });
        expect(system.syspromptLibraryId).toMatch(/^[0-9a-f-]{36}$/);
        expect(campaign.value.setup.gameSystemStates[result.systemId]).toBe(true);
        expect(campaign.value.blockOrder).toContain('REPUTATION');
        expect(global.value.connectionProfileId).toBeUndefined();
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Other', mutationId: 'other' });
        expect(repository.getComponent('campaign', other.chatId, 'campaign-config').value.setup).toBeUndefined();
        const { value: tracker } = repository.getComponent('campaign', chat.chatId, 'tracker');
        expect(tracker.currentMemo).toBe('[CHARACTER]Fuel: 20[/CHARACTER]');
    });
    test('a failure after both writes rolls back catalog, activation, lifecycle and receipt together', () => {
        const input = approval();
        const before = repository.database.prepare('SELECT count(*) n FROM multihog_lifecycle_events').get().n;
        repository.testHooks = { beforeCommit() { throw new Error('Injected approval crash'); } };
        expect(() => repository.approveGameSystem(input)).toThrow('Injected approval crash');
        repository.testHooks = {};
        expect(repository.getComponent('global', 'current', 'global-config').revision).toBe(input.expectedGlobalRevision);
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(input.expectedCampaignRevision);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_lifecycle_events').get().n).toBe(before);
        expect(repository.approveGameSystem(input).ok).toBe(true);
    });
    test('approval retry remains one bundle across restart; changed reuse, stale revisions and invalid drafts write nothing', () => {
        const input = approval();
        const result = repository.approveGameSystem(input);
        repository.close(); repository = new MultihogRepository(directories.root);
        expect(repository.approveGameSystem(input).systemId).toBe(result.systemId);
        expect(repository.getComponent('global', 'current', 'global-config').value.gameSystemDatabase).toHaveLength(1);
        expect(() => repository.approveGameSystem({ ...input, draft: approvedDraft({ name: 'Changed' }) })).toThrow();
        expect(() => repository.approveGameSystem({ ...input, mutationId: 'stale' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => repository.approveGameSystem(approval(approvedDraft({ trackerContent: '[OTHER]wrong[/OTHER]' }), { mutationId: 'invalid-draft' }))).toThrow();
        expect(() => repository.approveGameSystem(approval(approvedDraft(), { existingSystemId: 'missing', mutationId: 'missing-target' }))).toThrow();
        expect(() => repository.approveGameSystem(approval(approvedDraft(), { mutationId: 'duplicate-tag' }))).toThrow(expect.objectContaining({ code: 'GAME_SYSTEM_TAG_CONFLICT' }));
        expect(repository.getComponent('global', 'current', 'global-config').value.gameSystemDatabase).toHaveLength(1);
    });
    test('campaign-less approval creates an explicitly global disabled library bundle', () => {
        const result = repository.approveGameSystem(approval(approvedDraft({ saveMode: 'disabled' }), { chatId: '', mutationId: 'global-approval' }));
        const global = repository.getComponent('global', 'current', 'global-config').value;
        expect(global.gameSystemDatabase.find(item => item.id === result.systemId)).toMatchObject({ scope: 'global', globalEnabled: false });
        expect(global.syspromptSnippetDatabase.find(item => item.tag === 'reputation')).toMatchObject({ scope: 'global', globalEnabled: false });
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(1);
    });

    test('editing preserves bundle identity and unrelated fields; removing a half removes its activation', () => {
        const created = repository.approveGameSystem(approval());
        const global = repository.getComponent('global', 'current', 'global-config').value;
        const record = global.gameSystemDatabase.find(item => item.id === created.systemId);
        const snippetId = record.syspromptLibraryId;
        record.customExtension = { retained: true };
        // Seed unknown persisted extension metadata directly, not through a public write bypass.
        const payload = JSON.stringify(global);
        repository.database.prepare(`UPDATE multihog_components SET payload = ?, checksum = ?
            WHERE scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config'`)
            .run(payload, createHash('sha256').update(payload).digest('hex'));
        const edited = repository.approveGameSystem(approval(approvedDraft({ name: 'Faction Reputation', includeGm: false }), {
            existingSystemId: created.systemId, mutationId: 'edit-system',
        }));
        expect(edited.systemId).toBe(created.systemId);
        const after = repository.getComponent('global', 'current', 'global-config').value;
        expect(after.gameSystemDatabase).toHaveLength(1);
        expect(after.gameSystemDatabase[0]).toMatchObject({ name: 'Faction Reputation', syspromptLibraryId: null, customExtension: { retained: true } });
        expect(after.syspromptSnippetDatabase.some(item => item.id === snippetId)).toBe(false);
        const setup = repository.getComponent('campaign', chat.chatId, 'campaign-config').value.setup;
        expect(setup.gameSystemStates[created.systemId]).toBe(true);
        expect(setup.syspromptStates?.[snippetId]).toBeUndefined();
    });

    function manage(systemId, operation, overrides = {}) {
        const { draft, ...contract } = approval();
        return { ...contract, operation: { systemId, ...operation }, mutationId: `manage-${operation.type}`, ...overrides };
    }
    test('bundle activation and scope atomically update both linked halves without changing identity', () => {
        const { systemId } = repository.approveGameSystem(approval());
        const input = manage(systemId, { type: 'enabled', enabled: false });
        const result = repository.manageGameSystem(input);
        expect(repository.manageGameSystem(input)).toEqual(result);
        let global = repository.getComponent('global', 'current', 'global-config').value;
        expect(global.gameSystems.find(item => item.id === systemId).enabled).toBe(false);
        expect(global.customFields.find(item => item.tag === 'REPUTATION').enabled).toBe(false);
        expect(global.customSyspromptLibrary.find(item => item.tag === 'reputation').enabled).toBe(false);
        repository.manageGameSystem(manage(systemId, { type: 'scope', scope: 'global' }));
        global = repository.getComponent('global', 'current', 'global-config').value;
        expect(global.gameSystemDatabase.find(item => item.id === systemId)).toMatchObject({ scope: 'global', globalEnabled: false });
        expect(global.trackerModuleDatabase.find(item => item.tag === 'REPUTATION')).toMatchObject({ scope: 'global', globalEnabled: false });
        repository.manageGameSystem(manage(systemId, { type: 'enabled', enabled: true }, { chatId: '', mutationId: 'enable-global' }));
        expect(repository.getComponent('global', 'current', 'global-config').value.gameSystemDatabase[0].globalEnabled).toBe(true);
        expect(() => repository.manageGameSystem(manage(systemId, { type: 'scope', scope: 'chat' }, { chatId: '', mutationId: 'scope-without-chat' })))
            .toThrow(expect.objectContaining({ code: 'GAME_SYSTEM_CAMPAIGN_REQUIRED' }));
    });
    test('deleting removes only linked definitions and references in every campaign, with atomic rollback and retry', () => {
        const { systemId } = repository.approveGameSystem(approval());
        const global = repository.getComponent('global', 'current', 'global-config').value;
        const system = global.gameSystemDatabase.find(item => item.id === systemId);
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Other', mutationId: 'other' });
        const setup = { version: 4, gameSystemStates: { [systemId]: true, unrelated: true },
            customFieldStates: { REPUTATION: true, OTHER: false }, syspromptSnippetStates: { [system.syspromptLibraryId]: true, another: false } };
        repository.commitComponent({ scope: 'campaign', scopeId: other.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'other-config', operations: [{ type: 'set', path: 'setup', value: setup },
                { type: 'set', path: 'blockOrder', value: ['CHARACTER', 'REPUTATION', 'OTHER'] },
                { type: 'set', path: 'syspromptSectionOrder', value: [`lib:${system.syspromptLibraryId}`, 'base:world'] }] });
        const input = manage(systemId, { type: 'delete' });
        repository.testHooks = { beforeCommit() { throw new Error('Deletion crash'); } };
        expect(() => repository.manageGameSystem(input)).toThrow('Deletion crash'); repository.testHooks = {};
        expect(repository.getComponent('campaign', other.chatId, 'campaign-config').value.setup).toEqual(setup);
        const deleted = repository.manageGameSystem(input);
        expect(deleted.affectedCampaigns).toEqual([{ chatId: other.chatId, revision: 2 }]);
        expect(repository.getComponent('global', 'current', 'global-config').value.gameSystemDatabase).toEqual([]);
        const value = repository.getComponent('campaign', other.chatId, 'campaign-config').value;
        expect(value.setup).toEqual({ version: 4, gameSystemStates: { unrelated: true }, customFieldStates: { OTHER: false }, syspromptSnippetStates: { another: false } });
        expect(value.blockOrder).toEqual(['CHARACTER', 'OTHER']);
        expect(value.syspromptSectionOrder).toEqual(['base:world']);
        expect(repository.manageGameSystem(input)).toEqual(deleted);
    });
    test('malformed actions, stale management reviews and missing IDs cannot write', () => {
        const { systemId } = repository.approveGameSystem(approval());
        for (const operation of [{ type: 'enabled', enabled: 'false' }, { type: 'scope', scope: 'anything' },
            { type: 'delete', enabled: true }, { type: 'replace', value: {} }]) {
            expect(() => repository.manageGameSystem(manage(systemId, operation))).toThrow(expect.objectContaining({ code: 'INVALID_GAME_SYSTEM_ACTION' }));
        }
        expect(() => repository.manageGameSystem(manage(systemId, { type: 'delete' }, { expectedCampaignRevision: 99 })))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => repository.manageGameSystem(manage('missing', { type: 'delete' })))
            .toThrow(expect.objectContaining({ code: 'GAME_SYSTEM_TARGET_NOT_FOUND' }));
        expect(() => repository.approveGameSystem({ ...approval(), operation: { type: 'delete', systemId } }))
            .toThrow(expect.objectContaining({ code: 'INVALID_GAME_SYSTEM_DRAFT' }));
        expect(() => repository.manageGameSystem({ ...manage(systemId, { type: 'delete' }), draft: approvedDraft() }))
            .toThrow(expect.objectContaining({ code: 'INVALID_GAME_SYSTEM_ACTION' }));
        expect(repository.getComponent('global', 'current', 'global-config').value.gameSystemDatabase).toHaveLength(1);
    });
    test('another affected campaign with queued jobs blocks the entire deletion', () => {
        const { systemId } = repository.approveGameSystem(approval());
        const other = chats.createChat({ kind: 'character', ownerKey: 'busy', name: 'Busy', mutationId: 'busy' });
        repository.commitComponent({ scope: 'campaign', scopeId: other.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'busy-setup', operations: [{ type: 'set', path: 'setup', value: { version: 4, gameSystemStates: { [systemId]: true } } }] });
        chats.queueGeneration({ chatId: other.chatId, expectedRevision: other.revision, loadToken: other.loadToken,
            mutationId: 'busy-turn', profileId: profile.id, userMessage: { is_user: true, mes: 'Waiting turn.' } });
        const before = repository.getComponent('global', 'current', 'global-config');
        expect(() => repository.manageGameSystem(manage(systemId, { type: 'delete' })))
            .toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
        expect(repository.getComponent('global', 'current', 'global-config')).toEqual(before);
        expect(repository.getComponent('campaign', other.chatId, 'campaign-config').value.setup.gameSystemStates[systemId]).toBe(true);
    });
    test('editing a global disabled bundle updates shared activation when explicitly applied', () => {
        const created = repository.approveGameSystem(approval(approvedDraft({ saveMode: 'disabled' }), { chatId: '', mutationId: 'global-create' }));
        repository.approveGameSystem(approval(approvedDraft({ saveMode: 'apply' }), {
            chatId: '', existingSystemId: created.systemId, mutationId: 'global-edit',
        }));
        const value = repository.getComponent('global', 'current', 'global-config').value;
        expect(value.gameSystemDatabase.find(item => item.id === created.systemId).globalEnabled).toBe(true);
        expect(value.trackerModuleDatabase.find(item => item.tag === 'REPUTATION').globalEnabled).toBe(true);
        expect(value.syspromptSnippetDatabase.find(item => item.tag === 'reputation').globalEnabled).toBe(true);
    });

    const sectionId = 'c37a2d21-4a65-4e14-b317-36e6c4913ab0';
    const createSection = () => ({ type: 'create', id: sectionId, tag: 'weather_custom', content: 'Narrate the weather.',
        description: 'Weather', enabled: true, scope: 'chat', icon: 'fa-pen-to-square' });
    function control(operations, overrides = {}) {
        const { draft, ...contract } = approval();
        return { ...contract, operations, mutationId: 'control-room', ...overrides };
    }
    test('Control Room commits typed catalog creation and campaign activation once across restart', () => {
        const input = control([createSection(), { type: 'order', keys: ['lib:' + sectionId, 'base:loot'] }]);
        const result = repository.commitControlRoom(input);
        expect(repository.getComponent('global', 'current', 'global-config').value.syspromptSnippetDatabase.find(item => item.id === sectionId))
            .toMatchObject({ content: '<weather_custom>\nNarrate the weather.\n</weather_custom>', scope: 'chat' });
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').value).toMatchObject({
            setup: { syspromptSnippetStates: { [sectionId]: true } }, syspromptSectionOrder: ['lib:' + sectionId, 'base:loot'],
        });
        repository.close(); repository = new MultihogRepository(directories.root);
        expect(repository.commitControlRoom(input)).toEqual(result);
        expect(repository.getComponent('global', 'current', 'global-config').value.syspromptSnippetDatabase.filter(item => item.id === sectionId)).toHaveLength(1);
    });
    test('Control Room base toggles change campaign configuration only; manual mode changes global only', () => {
        const global = repository.getComponent('global', 'current', 'global-config').revision;
        repository.commitControlRoom(control([{ type: 'section-enabled', key: 'base:loot', enabled: false }]));
        expect(repository.getComponent('global', 'current', 'global-config').revision).toBe(global);
        const campaign = repository.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(campaign.value.syspromptModules.loot).toBe(false);
        repository.commitControlRoom(control([{ type: 'main-mode', enabled: true }], { mutationId: 'manual-mode' }));
        expect(repository.getComponent('global', 'current', 'global-config').value.customSysprompt).toBe(true);
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config')).toEqual(campaign);
    });
    test('quest policies couple deadlines/frustration atomically and preserve unrelated sparse flags', () => {
        const input = control([{ type: 'quest-policy', key: 'questsDeadlines', enabled: true }, { type: 'quest-policy', key: 'questsFrustration', enabled: true }]);
        const result = repository.commitControlRoom(input);
        expect(repository.commitControlRoom(input)).toEqual(result);
        let campaign = repository.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(resolvePromptSettings(campaign.value).syspromptModules).toMatchObject({ questsDeadlines: true, questsFrustration: true, resting: false });
        expect(campaign.value.syspromptModules).not.toHaveProperty('questsDeadlines');
        repository.commitControlRoom(control([{ type: 'quest-policy', key: 'questsDeadlines', enabled: false }], { mutationId: 'disable-deadlines' }));
        campaign = repository.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(campaign.value.syspromptModules).toMatchObject({ questsDeadlines: false, questsFrustration: false });
        expect(campaign.value.syspromptModules.resting).toBe(false);
    });
    test('invalid quest policy or injected failure rolls back every option and coupled party field', () => {
        repository.commitControlRoom(control([{ type: 'quest-policy', key: 'questsDeadlines', enabled: false }], { mutationId: 'fixture-no-deadlines' }));
        const before = repository.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(() => repository.commitControlRoom(control([{ type: 'section-enabled', key: 'base:party_bench', enabled: false },
            { type: 'quest-policy', key: 'questsFrustration', enabled: true }]))).toThrow('Enable quest deadlines');
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config')).toEqual(before);
        const input = control([{ type: 'quest-policy', key: 'questsDeadlines', enabled: true }, { type: 'section-enabled', key: 'base:party_bench', enabled: false }]);
        repository.testHooks.beforeCommit = () => { throw new Error('policy crash'); };
        expect(() => repository.commitControlRoom(input)).toThrow('policy crash'); delete repository.testHooks.beforeCommit;
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config')).toEqual(before);
        repository.commitControlRoom(input);
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').value.modules['benched party']).toBe(false);
    });
    test('Party/Bench toggles persist coupled module leaves without copying factory modules', () => {
        repository.commitControlRoom(control([{ type: 'section-enabled', key: 'base:party_bench', enabled: false }]));
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').value.modules).toEqual({ 'benched party': false });
        repository.commitControlRoom(control([{ type: 'section-enabled', key: 'base:party_bench', enabled: true }], { mutationId: 'enable-bench' }));
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').value.modules).toEqual({});
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').value.syspromptModules).not.toHaveProperty('party_bench');
    });
    test('optional toggles follow an active unlocked override and keep catalog identity intact', () => {
        const before = repository.getComponent('global', 'current', 'global-config').value.syspromptSnippetDatabase.find(row => row.id === fixtureSectionId);
        repository.commitControlRoom(control([{ type: 'section-enabled', key: 'base:resting', enabled: false }]));
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').value.setup.syspromptSnippetStates[fixtureSectionId]).toBe(false);
        expect(repository.getComponent('global', 'current', 'global-config').value.syspromptSnippetDatabase.find(row => row.id === fixtureSectionId)).toEqual(before);
    });
    test.each(['loot', 'CYOA_mode'])('Control Room %s unlock seeds shipped text; re-lock removes the override and restores its default', tag => {
        repository.commitControlRoom(control([{ type: 'unlock', tag, id: sectionId }]));
        const snippet = repository.getComponent('global', 'current', 'global-config').value.syspromptSnippetDatabase.find(item => item.id === sectionId);
        expect(snippet).toMatchObject({ origin: 'unlocked_base', baseTag: tag });
        expect(snippet.content.length).toBeGreaterThan(100);
        repository.commitControlRoom(control([{ type: 'edit', id: sectionId, tag, content: 'Custom loot.', description: 'Custom' }], { mutationId: 'edit-loot' }));
        expect(repository.getComponent('global', 'current', 'global-config').value.syspromptSnippetDatabase.find(item => item.id === sectionId).content).toContain('Custom loot.');
        repository.commitControlRoom(control([{ type: 'relock', tag }], { mutationId: 'relock' }));
        expect(repository.getComponent('global', 'current', 'global-config').value.syspromptSnippetDatabase.some(item => item.id === sectionId)).toBe(false);
        const restored = repository.getComponent('campaign', chat.chatId, 'campaign-config').value;
        expect(restored.syspromptModules).not.toHaveProperty(tag); expect(resolvePromptSettings(restored).syspromptModules[tag]).toBe(true);
    });
    test('Control Room invalid later operations and a crash roll back the entire catalog and campaign write', () => {
        const before = repository.getComponent('global', 'current', 'global-config');
        expect(() => repository.commitControlRoom(control([createSection(), { type: 'delete', id: 'missing' }]))).toThrow();
        expect(repository.getComponent('global', 'current', 'global-config')).toEqual(before);
        const input = control([createSection(), { type: 'section-enabled', key: 'base:loot', enabled: false }]);
        repository.testHooks = { beforeCommit() { throw new Error('Control Room crash'); } };
        expect(() => repository.commitControlRoom(input)).toThrow('Control Room crash'); repository.testHooks = {};
        expect(repository.getComponent('global', 'current', 'global-config')).toEqual(before);
        expect(repository.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(1);
        expect(repository.commitControlRoom(input).ok).toBe(true);
    });
    test('Control Room rejects stale, oversized, forged and identity-changing operations without writing', () => {
        const before = repository.getComponent('global', 'current', 'global-config');
        for (const operations of [[], Array(501).fill({ type: 'reset' }), [{ type: 'unlock', tag: 'loot', id: sectionId, content: 'Forged seed' }],
            [{ ...createSection(), id: 'timestamp' }], [{ type: 'order', keys: ['base:loot', 'base:loot'] }],
            [{ type: 'edit', id: fixtureSectionId, tag: 'other', content: 'Rename built-in', description: '' }],
            [{ type: 'create', ...createSection(), tag: 'loot' }], [{ type: 'main-mode', enabled: 'false' }]]) {
            expect(() => repository.commitControlRoom(control(operations))).toThrow();
        }
        expect(() => repository.commitControlRoom(control([{ type: 'reset' }], { expectedGlobalRevision: 999 })))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(repository.getComponent('global', 'current', 'global-config')).toEqual(before);
    });
    test.each([false, true])('Control Room deletion clears matching references in another campaign (recycled: %s)', recycled => {
        repository.commitControlRoom(control([createSection()]));
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Other', mutationId: 'other' });
        repository.commitComponent({ scope: 'campaign', scopeId: other.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'other-control', operations: [{ type: 'set', path: 'setup', value: { version: 4, syspromptSnippetStates: { [sectionId]: true, other: true } } },
                { type: 'set', path: 'syspromptSectionOrder', value: ['lib:' + sectionId, 'base:loot'] }] });
        const deleted = recycled ? chats.deleteChat({ chatId: other.chatId, expectedRevision: other.revision,
            loadToken: other.loadToken, mutationId: 'recycle-other' }) : null;
        repository.commitControlRoom(control([{ type: 'delete', id: sectionId }], { mutationId: 'delete-section' }));
        if (deleted) {
            expect(() => repository.getComponent('campaign', other.chatId, 'campaign-config')).toThrow('Chat not found.');
            chats.restoreChat({ chatId: other.chatId, expectedRevision: deleted.revision, mutationId: 'restore-other' });
        }
        expect(repository.getComponent('campaign', other.chatId, 'campaign-config').value).toMatchObject({
            setup: { syspromptSnippetStates: { other: true } }, syspromptSectionOrder: ['base:loot'],
        });
        expect(repository.getComponent('campaign', other.chatId, 'campaign-config').value.setup.syspromptSnippetStates).not.toHaveProperty(sectionId);
    });
});
