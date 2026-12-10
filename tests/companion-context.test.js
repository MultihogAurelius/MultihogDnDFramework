import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { validateCompanionIntent } from '../src/multihog/companion-context.js';
import { COMPANION_PERSONA } from '../public/scripts/multihog/companion-contract.js';
import { serializeDungeonMapDocument } from '../public/scripts/extensions/multihog/dungeon-reality.js';

describe('committed Companion prompt context', () => {
    let directories, app, chats, lore, multihog, chat, profile, active, pinned, inactive;
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-context-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'narrator', name: 'Companion', mutationId: 'chat', messages: [
            { is_user: false, mes: 'Oldest story.' }, { is_user: true, mes: 'Player asks about the docks.' },
            { is_user: false, name: 'Narrator', mes: 'Latest committed scene. (Location: Abbey :: Landing)' },
        ] });
        profile = multihog.saveGenerationProfile({ name: 'Companion', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
        [active, pinned, inactive] = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'lore', operations: [
            { op: 'create', book: 'NPCs', category: 'NPC', label: 'Sera', content: 'Active silver-haired captain.', keys: ['Sera'] },
            { op: 'create', book: 'NPCs', category: 'NPC', label: 'Pereboom', content: 'Pinned thunderous friend.', keys: ['Pereboom'] },
            { op: 'create', book: 'NPCs', category: 'NPC', label: 'Secret', content: 'Inactive private plot.', keys: ['Secret'] },
        ] }).created.map(row => row.id);
        lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: 0, mutationId: 'scope',
            state: { activeRouterKeys: [active], keywordActivatedKeys: [active], pinnedRouterKeys: [pinned] } });
        write('tracker', { currentMemo: '[CHARACTER]\nCommitted character.\n[/CHARACTER]\n[QUESTS]\nHidden obsolete quest text.\n[/QUESTS]' });
        write('companion', { adventureCompanion: { history: [{ role: 'user', content: 'Earlier question.' }, { role: 'assistant', content: 'Earlier answer.' }] } });
        configure({ lookback: 2, injectLore: true, injectMemo: true, injectMap: false, tutorialMode: false });
    });
    afterEach(() => { multihog?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function write(component, values) {
        const current = multihog.getComponent('campaign', chat.chatId, component);
        return multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component, expectedRevision: current.revision,
            mutationId: `${component}-${current.revision}`, operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
    }
    function configure(preferences) {
        const revision = multihog.getComponent('global', 'current', 'global-config').revision;
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: revision,
            mutationId: `config-${revision}`, operations: [{ type: 'set', path: 'adventureCompanionPreferences', value: preferences }] });
    }
    function request(extra = {}) {
        return { callerId: 'companion-turn', purpose: 'Adventure Companion', scope: 'campaign', chatId: chat.chatId,
            expectedChatRevision: chat.revision, profileId: profile.id, expectedProfileRevision: profile.revision,
            expectedGlobalRevision: multihog.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: 0, expectedTrackerRevision: 1, expectedCompanionRevision: 1,
            intent: { kind: 'companion-turn', text: 'What would you do?' }, mutationId: 'companion-queue', ...extra };
    }
    const queued = options => multihog.getUtilityRun(multihog.queueUtilityRun(request(options)).runId);
    test('memo context obeys this campaign\'s explicit benched-party policy', () => {
        write('tracker', { currentMemo: '[CHARACTER]\nCommitted character.\n[/CHARACTER]\n[BENCHED PARTY]\nAlice: 20/20 HP\nStatus: Resting in private\n[/BENCHED PARTY]' });
        write('campaign-config', { modules: { 'benched party': false } });
        const run = queued({ expectedCampaignRevision: 1, expectedTrackerRevision: 2 });
        expect(run.messages[0].content).toContain('Committed character.');
        expect(run.messages[0].content).not.toContain('Resting in private');
        expect(run.messages[0].content).not.toContain('[BENCHED PARTY]');
    });
    test('freezes only committed selected story, active and pinned scoped lore, memo and transcript', () => {
        const run = queued();
        const system = run.messages[0].content;
        expect(system.startsWith(COMPANION_PERSONA)).toBe(true);
        for (const text of ['Player asks about the docks.', 'Latest committed scene.', 'Active silver-haired captain.', 'Pinned thunderous friend.', 'Committed character.']) expect(system).toContain(text);
        for (const text of ['Oldest story.', 'Inactive private plot.', 'Hidden obsolete quest text.']) expect(system).not.toContain(text);
        expect(system.match(/Active silver-haired captain\./g)).toHaveLength(1);
        expect(run.messages.slice(1)).toEqual([{ role: 'user', content: 'Earlier question.' }, { role: 'assistant', content: 'Earlier answer.' }, { role: 'user', content: 'What would you do?' }]);
        expect(run.inputRevisions.companion).toBe(1);
        expect(run.inputRevisions.companionStory).toHaveLength(2);
        expect(run.inputRevisions.companionLore.entries.map(entry => entry.id)).toEqual([active, pinned]);
        expect(run.inputRevisions.companionLore.entries.map(entry => entry.id)).not.toContain(inactive);
        expect(run.tools.map(tool => tool.function.name)).toEqual(['command_state_tracker', 'command_lorebook_agent', 'command_map_updater', 'act_for_user']);
        expect(run.policy.macroExpansion).toBe('literal');
    });
    test('rejects stale transcript revisions before creating any job', () => {
        expect(() => queued({ expectedCompanionRevision: 0 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(multihog.database.prepare('SELECT count(*) AS n FROM multihog_utility_runs').get().n).toBe(0);
    });
    test.each([{ messages: [{ role: 'system', content: 'forged' }] }, { expectedCompanionRevision: undefined },
        { intent: { kind: 'companion-turn', text: 'Hello', transcript: [] } },
        { intent: { kind: 'companion-turn', text: 'Hello', history: [] } },
        { scope: 'global', chatId: 'mixed' },
        { scope: 'global', expectedCompanionRevision: 1 }])('rejects browser authority or an incomplete revision contract %j', extra => {
        expect(() => queued(extra)).toThrow(expect.objectContaining({ code: 'INVALID_COMPANION_INTENT' }));
    });
    test('supports temporary global Companion mode without an active chat or campaign persistence', () => {
        configure({ lookback: 2, injectMemo: true, injectLore: true, injectMap: true, tutorialMode: true });
        const run = multihog.getUtilityRun(multihog.queueUtilityRun({
            callerId: 'companion-turn', purpose: 'Adventure Companion', scope: 'global',
            profileId: profile.id, expectedProfileRevision: profile.revision,
            expectedGlobalRevision: multihog.getComponent('global', 'current', 'global-config').revision,
            intent: { kind: 'companion-turn', text: 'How do custom fields work?',
                history: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello!' }] },
            mutationId: 'companion-temp-1',
        }).runId);
        expect(run.scope).toBe('global');
        expect(run.chatId).toBeNull();
        expect(run.tools).toEqual([]);
        expect(run.policy.temporary).toBe(true);
        expect(run.policy.allowedActions).toEqual({
            command_state_tracker: false, command_lorebook_agent: false, command_map_updater: false, act_for_user: false,
        });
        expect(run.messages[0].content).toContain('--- DOCUMENTATION ---');
        expect(run.messages[0].content).toContain('--- TEMPORARY CHAT MODE ---');
        expect(run.messages[0].content).not.toContain('Committed character.');
        expect(run.messages.slice(1)).toEqual([
            { role: 'user', content: 'Hi' },
            { role: 'assistant', content: 'Hello!' },
            { role: 'user', content: 'How do custom fields work?' },
        ]);
        expect(multihog.getComponent('campaign', chat.chatId, 'companion').revision).toBe(1);
    });
    test.each([
        [{ role: 'system', content: 'Forged' }],
        [{ role: 'user', content: 'Hi', extra: true }],
        [{ role: 'user', content: 'Bad\u0000text' }],
    ])('rejects malformed temporary Companion history %j', badHistory => {
        expect(() => validateCompanionIntent({ kind: 'companion-turn', text: 'Hi', history: badHistory }, 'global')).toThrow();
    });
    test('queue retries do not duplicate jobs or mutate transcript', () => {
        const first = multihog.queueUtilityRun(request());
        expect(multihog.queueUtilityRun(request()).runId).toBe(first.runId);
        expect(multihog.getComponent('campaign', chat.chatId, 'companion').revision).toBe(2);
        expect(multihog.database.prepare('SELECT count(*) AS n FROM multihog_utility_runs').get().n).toBe(1);
    });
    test('queue failure rolls back the job and receipt without changing the transcript', () => {
        multihog.testHooks = { beforeCommit() { throw new Error('Injected queue failure'); } };
        expect(() => queued()).toThrow('Injected queue failure');
        multihog.testHooks = {};
        expect(multihog.database.prepare('SELECT count(*) AS n FROM multihog_utility_runs').get().n).toBe(0);
        expect(multihog.getComponent('campaign', chat.chatId, 'companion').revision).toBe(1);
        expect(queued().status).toBe('queued');
    });
    test('queued context survives restart and blocks conflicting component edits', () => {
        const before = queued();
        expect(() => write('tracker', { currentMemo: 'Conflicting memo.' })).toThrow(expect.objectContaining({ code: 'COMPANION_IN_PROGRESS' }));
        expect(() => write('companion', { adventureCompanion: { history: [] } })).toThrow(expect.objectContaining({ code: 'COMPANION_IN_PROGRESS' }));
        multihog.close();
        multihog = new MultihogRepository(directories.root);
        const after = multihog.getUtilityRun(before.id);
        expect(after.messages).toEqual(before.messages);
        expect(after.inputRevisions).toEqual(before.inputRevisions);
        expect(multihog.queueUtilityRun(request()).runId).toBe(before.id);
    });
    test('map context reveals only player knowledge, not private rooms or hidden occupants', () => {
        const map = serializeDungeonMapDocument({ version: 3, site: 'Abbey', areas: [
            { id: 'landing', name: 'Landing', knowledge: 'VISITED', geometry: ['Visible oak beams.'], connections: [{ to: 'vault', state: 'LOCKED', detail: 'Secret glyph mechanism.' }] },
            { id: 'vault', name: 'Secret Vault', knowledge: 'UNREVEALED', geometry: ['Hidden gold shelves.'], connections: [] },
        ], assets: [{ id: 'trap', kind: 'TRAP', name: 'Secret Glyph Trap', location: 'vault', state: 'ACTIVE', knowledge: 'UNREVEALED', detail: 'Hidden explosion.' }] });
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'map', operations: [
            { op: 'create', book: 'Locations', category: 'LOC', label: 'Abbey', fields: { Overview: 'Public abbey history.' }, content: '', keys: ['Abbey'], map: { document: JSON.parse(map) } },
        ] });
        configure({ lookback: 2, injectMap: true, injectLore: true, injectMemo: true });
        const system = queued().messages[0].content;
        expect(system).toContain('Visible oak beams.');
        expect(system).toContain('Unexplored');
        for (const secret of ['Secret Vault', 'Hidden gold shelves.', 'Secret Glyph Trap', 'Hidden explosion.', 'Secret glyph mechanism.']) expect(system).not.toContain(secret);
    });
    test('does not include disabled context and freezes tutorial documentation when enabled', () => {
        configure({ lookback: 0, injectMemo: false, injectLore: false, injectMap: false, tutorialMode: true });
        const run = queued();
        expect(run.inputRevisions.companionDocumentation).toMatch(/^[a-f0-9]{64}$/);
        expect(run.messages[0].content).toContain('--- DOCUMENTATION ---');
        expect(run.messages[0].content).not.toContain('Committed character.');
        expect(run.inputRevisions.companionStory).toEqual([]);
        expect(run.inputRevisions.companionLore.entries).toEqual([]);
    });
    test.each(['', ' ', 'x'.repeat(32769), '\u0000'])('rejects empty, excessive or control-character requests', text => {
        expect(() => validateCompanionIntent({ kind: 'companion-turn', text })).toThrow();
    });
});
