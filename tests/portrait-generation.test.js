import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { parseGeneratedPortraitPrompt } from '../src/multihog/portrait-generation.js';

describe('server-owned portrait context and output', () => {
    let directories, app, chats, lore, multihog, chat, profile, npc, absent, parent, location;
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'portrait-generation-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root); lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); multihog = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'narrator', name: 'Art campaign', mutationId: 'chat', messages: [
            { is_user: false, name: 'Narrator', mes: 'Earlier committed scene.' },
            { is_user: true, name: 'Player', mes: 'A player request.' },
            { is_user: false, name: 'Narrator', mes: 'Sera Venn crosses the market. <choices>Ask Absent Smith.</choices>' },
        ] });
        profile = multihog.saveGenerationProfile({ name: 'Portrait', provider: 'openrouter', config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
        const result = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'lore', operations: [
            { op: 'create', book: 'NPCs', category: 'NPC', label: 'Sera Venn', content: 'Captain with silver hair.', keys: ['Sera', 'market'] },
            { op: 'create', book: 'NPCs', category: 'NPC', label: 'Absent Smith', content: 'Absent private body.', keys: ['market'] },
            { op: 'create', book: 'Locations', category: 'LOC', label: 'Malarkey', content: 'Parent stone architecture.', keys: ['Malarkey'] },
            { op: 'create', book: 'Locations', category: 'LOC', label: 'Malarkey :: Ward', content: 'Specific riverside ward.', keys: ['Ward'] },
        ] });
        [npc, absent, parent, location] = result.created.map(row => row.id);
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'tracker',
            operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Cormac', bio: 'Player blue coat.' } }, { type: 'set', path: 'currentMemo', value: '[CHARACTER]\nCormac: 10/10 HP\n[/CHARACTER]' }] });
    });
    afterEach(() => { multihog?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function subject(kind, entryId) {
        return chats.resolveVisualSubject({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: entryId ? { kind, entryId } : { kind: 'player' }, mutationId: `resolve-${entryId || kind}` }).subject;
    }
    function request(mode = 'npc', target = subject('npc', npc)) {
        return { callerId: 'portrait-subject', purpose: 'Visual Prompt', scope: 'campaign', chatId: chat.chatId, expectedChatRevision: chat.revision,
            profileId: profile.id, expectedProfileRevision: profile.revision, expectedGlobalRevision: multihog.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: 0, expectedTrackerRevision: 1, expectedVisualRevision: multihog.getComponent('campaign', chat.chatId, 'visual').revision,
            intent: { kind: 'visual-prompt', mode, subjectId: target.id, subjectChecksum: target.checksum }, mutationId: `prompt-${mode}` };
    }
    function configure(values) {
        const revision = multihog.getComponent('global', 'current', 'global-config').revision;
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: revision, mutationId: `config-${revision}`,
            operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
    }
    test('NPC prompt uses authoritative identity, configured prompt and no unrelated inactive body', () => {
        configure({ portraitNpcSystemPrompt: 'Describe {{name}} in {{wordtarget}} words.', portraitPromptWordTarget: 123, portraitUseStoryLookback: false });
        const queued = multihog.queueUtilityRun(request()); const run = multihog.getUtilityRun(queued.runId);
        expect(run.messages[0].content).toBe('Describe Sera Venn in 123 words.');
        expect(run.messages[1].content).toContain('Captain with silver hair.');
        expect(run.messages[1].content).not.toContain('Absent private body.');
        expect(run.messages[1].content).not.toContain('Earlier committed scene.');
        expect(run.policy).toMatchObject({ resultContract: 'visual-prompt-v1', macroExpansion: 'literal' });
        expect(run.inputRevisions.visualSubject.entryId).toBe(npc);
    });
    test('portrait story toggle and count are respected; active scoped bodies are available to character mode', () => {
        configure({ portraitUseStoryLookback: true, portraitStoryLookback: 1 });
        lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: lore.getScopeState(chat.chatId).revision, state: { activeRouterKeys: [npc] }, mutationId: 'activate' });
        const run = multihog.getUtilityRun(multihog.queueUtilityRun(request('character', subject('player'))).runId);
        expect(run.messages[1].content).toContain('Player blue coat.');
        expect(run.messages[1].content).toContain('Sera Venn crosses the market.');
        expect(run.messages[1].content).toContain('Captain with silver hair.');
        expect(run.messages[1].content).not.toContain('Earlier committed scene.');
    });
    test('location prompts always include the last two narrator replies, player and parent chain; choices/keyword matches do not establish presence', () => {
        configure({ portraitUseStoryLookback: false, portraitLocationIncludePresentNpcs: true });
        const run = multihog.getUtilityRun(multihog.queueUtilityRun(request('location', subject('location', location))).runId);
        const prompt = run.messages[1].content;
        expect(prompt).toContain('Malarkey :: Ward'); expect(prompt).toContain('Specific riverside ward.');
        expect(prompt).toContain('Parent stone architecture.'); expect(prompt).toContain('Earlier committed scene.');
        expect(prompt).toContain('Player blue coat.'); expect(prompt).toContain('Characters Present Now: Sera Venn');
        expect(prompt).not.toContain('Absent private body.');
        expect(run.inputRevisions.visualLoreEntries).toEqual(expect.arrayContaining([{ id: npc, revision: 1 }, { id: parent, revision: 1 }]));
    });
    test('parent art context reads UUID-owned references, never retired display-name maps', () => {
        const target = subject('location', parent);
        multihog.commitVisualReference({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
            target: { subjectId: target.id, subjectChecksum: target.checksum }, reference: 'https://example.test/parent.png', mutationId: 'parent-art' });
        const stored = multihog.getStoredComponent('campaign', chat.chatId, 'visual').value;
        expect(stored.visualReferences[target.id]).toBe('https://example.test/parent.png');
        expect(stored.customLocationImages).toBeUndefined();
        const run = multihog.getUtilityRun(multihog.queueUtilityRun(request('location', subject('location', location))).runId);
        expect(run.messages[1].content).toContain('Reference scene art exists: match its palette');
        expect(run.messages[1].content).not.toContain('https://example.test/parent.png');
    });
    test('duplicate parent breadcrumbs fail before queuing rather than choosing a book or donating its picture', () => {
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'duplicate-parent', operations: [
            { op: 'create', book: 'Renamed parent book', category: 'LOC', label: 'Malarkey', content: 'Another parent identity.', keys: [] },
        ] });
        expect(() => multihog.queueUtilityRun(request('location', subject('location', location))))
            .toThrow(expect.objectContaining({ code: 'AMBIGUOUS_LOCATION' }));
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_utility_runs').get().n).toBe(0);
    });
    test('same-label NPCs remain separate compact identities even when the player has that label', () => {
        configure({ portraitLocationIncludePresentNpcs: true });
        const duplicate = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'duplicate-npc', operations: [
            { op: 'create', book: 'Another NPC book', category: 'NPC', label: 'Sera Venn', content: 'A distinct captain with black hair.', keys: [] },
            { op: 'create', book: 'Seeds', category: 'NPC', label: 'Sera Venn', content: 'Private seed not scene context.', keys: [], extensions: { rpgSkeleton: true } },
        ] }).created[0].id;
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1, mutationId: 'same-name-player',
            operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera Venn', bio: 'The separate player.' } }] });
        const run = multihog.getUtilityRun(multihog.queueUtilityRun({ ...request('location', subject('location', location)), expectedTrackerRevision: 2 }).runId);
        const prompt = run.messages[1].content;
        expect(prompt).toContain(`Characters Present Now: Sera Venn [${npc}]`);
        expect(prompt).toContain(`Characters Present Now: Sera Venn [${duplicate}]`);
        expect(prompt).toContain('The separate player.');
        expect(prompt).toContain('A distinct captain with black hair.');
        expect(prompt).not.toContain('Private seed not scene context.');
    });
    test('stale source/configuration/visual revisions, mode mismatches and forged bodies queue nothing', () => {
        const input = request();
        for (const overrides of [{ expectedVisualRevision: undefined }, { expectedTrackerRevision: undefined }, { expectedGlobalRevision: 99 },
            { expectedVisualRevision: 99 }, { intent: { ...input.intent, content: 'Browser body' } }, { messages: [] },
            { intent: { ...input.intent, subjectId: { toString: 'invalid' } } }, { intent: { ...input.intent, subjectChecksum: {} } },
            { intent: { ...input.intent, mode: 'location' } }]) expect(() => multihog.queueUtilityRun({ ...input, ...overrides })).toThrow();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'changed', operations: [{ op: 'replace', id: npc, content: 'Changed identity.' }] });
        expect(() => multihog.queueUtilityRun(input)).toThrow(expect.objectContaining({ code: 'IMAGE_SUBJECT_CONFLICT' }));
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_utility_runs').get().n).toBe(0);
    });
    test('retired browser-built portrait caller IDs fail completely, without a raw-prompt fallback', () => {
        for (const callerId of ['portrait-character', 'portrait-npc', 'portrait-location']) {
            expect(() => multihog.queueUtilityRun({ ...request(), callerId, intent: undefined, messages: [{ role: 'user', content: 'Browser body' }] }))
                .toThrow(expect.objectContaining({ code: 'INVALID_PORTRAIT_INTENT' }));
        }
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_utility_runs').get().n).toBe(0);
    });
    test('queued prompts freeze across restart and mock execution returns a validated preview without visual writes', async () => {
        const queued = multihog.queueUtilityRun(request());
        const snapshot = multihog.getUtilityRun(queued.runId).messages;
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.getUtilityRun(queued.runId).messages).toEqual(snapshot);
        const provider = { async *dispatch() { yield { type: 'delta', text: 'A silver-haired captain in a blue coat.' }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle(); coordinator.stop();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { prompt: 'A silver-haired captain in a blue coat.' } });
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });
    test('invalid provider prose enters explicit retry, never an acknowledged prompt preview', async () => {
        const queued = multihog.queueUtilityRun(request());
        const provider = { async *dispatch() { yield { type: 'delta', text: '```unsafe output```' }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle(); coordinator.stop();
        const run = multihog.getUtilityRun(queued.runId);
        expect(run.status).toBe('waiting_retry'); expect(run.error.code).toBe('INVALID_PORTRAIT_OUTPUT'); expect(run.output).toBeNull();
    });
    test.each(['', '```prompt```', '{{user}}', '<script>bad</script>', 'x'.repeat(16_001)])('rejects invalid output before acknowledging success', content => {
        expect(() => parseGeneratedPortraitPrompt(content)).toThrow(expect.objectContaining({ code: 'INVALID_PORTRAIT_OUTPUT' }));
    });
});
