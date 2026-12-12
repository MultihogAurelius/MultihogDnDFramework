import { changeLoreHistory } from './lore-history-intent.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { normalizeTemplateOutput, normalizeTemplatePersona } from '../public/scripts/multihog/template-persona.js';
import { parseGeneratedTheme, THEME_KEYS } from '../src/multihog/theme-generation.js';
import { createProviderDispatcher } from '../src/multihog/provider-dispatch.js';
import { write as writeCharacterCard } from '../src/character-card-parser.js';
import { parseGeneratedNpc, readNpcSource } from '../src/multihog/npc-generation.js';

describe('server-owned utility generation', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;
    let profile;

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-utility-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Campaign',
            messages: [], mutationId: 'create-chat' });
        profile = multihog.saveGenerationProfile({
            name: 'Utility', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'create-profile',
        });
    });

    afterEach(() => {
        multihog?.close();
        chats?.close();
        lore?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function request(overrides = {}) {
        return {
            callerId: 'test-utility', purpose: 'Test utility', scope: 'campaign',
            chatId: chat.chatId, expectedChatRevision: chat.revision,
            profileId: profile.id, expectedProfileRevision: profile.revision,
            messages: [{ role: 'system', content: 'Return a result.' }, { role: 'user', content: 'Go.' }],
            policy: { providerStreaming: true }, mutationId: 'utility-start', ...overrides,
        };
    }

    function themeRequest(overrides = {}) {
        return { callerId: 'theme-wizard', purpose: 'Theme Wizard', scope: 'global',
            profileId: profile.id, expectedProfileRevision: profile.revision, expectedGlobalRevision: 0,
            intent: { kind: 'tracker-theme', description: 'A calm ocean theme with {{user}} literal.', iterate: false },
            mutationId: 'theme-start', ...overrides };
    }

    test('utility dispatch records final request metrics and provider usage through its durable lease', async () => {
        const queued = multihog.queueUtilityRun(request({ policy: { providerStreaming: false } }));
        const provider = createProviderDispatcher({ fetchImpl: async () => Response.json({ choices: [{ message: { content: 'Result.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } }) });
        const worker = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value' });
        await worker.waitForIdle();
        const run = multihog.getUtilityRun(queued.runId);
        expect(run.status).toBe('succeeded');
        expect(run.providerAccounting).toHaveLength(1);
        expect(run.providerAccounting[0]).toMatchObject({ jobId: null, status: 'completed', usageStatus: 'reported', usage: { totalTokens: 24 } });
        expect(JSON.stringify(run.providerAccounting)).not.toContain('secret-value');
    });

    function moduleRequest(overrides = {}) {
        return { ...themeRequest(), callerId: 'ui-stock-module-ai', purpose: 'Stock Module Editor', scope: 'campaign',
            chatId: chat.chatId, expectedChatRevision: chat.revision, expectedCampaignRevision: 0,
            intent: { kind: 'stock-module-edit', target: 'time_24h', description: 'Clarify time.' }, ...overrides };
    }

    function biographyRequest(overrides = {}) {
        return { ...moduleRequest(), callerId: 'character-creator-persona-bio', purpose: 'Character Biography', expectedTrackerRevision: 0,
            intent: { kind: 'persona-biography', name: 'Sera', wordCount: 150 }, ...overrides };
    }

    function npcEditorFixture() {
        const seeded = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'npc-editor-seed', operations: [{ op: 'create', book: 'Campaign NPCs', category: 'NPC',
            fields: { Overview: 'Brave captain.' }, entry: { uid: 0, comment: 'Sera', key: ['Sera', 'Captain'], keysecondary: ['ship'], content: '',
                extensions: { rpgCategory: 'NPC', unrelated: { keep: true } }, unknown: 'preserve' } }] });
        const read = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, entryId: seeded.created[0].id };
        const snapshot = chats.readNpcEditorEntry(read);
        return { read, snapshot, commit: { ...read, expectedEntryRevision: snapshot.entry.revision, expectedBookRevision: snapshot.entry.bookRevision,
            expectedScopeRevision: snapshot.scopeRevision, content: 'Patient chronicle.', fields: { Overview: 'Patient captain.' }, mutationId: 'npc-editor-save' } };
    }

    test('NPC edits freeze compact scoped entry context and return validated previews without lore writes', async () => {
        const { snapshot } = npcEditorFixture();
        const entry = snapshot.entry;
        const input = moduleRequest({ callerId: 'panel-npc-ai-edit', purpose: 'NPC Entry Editor', intent: { kind: 'npc-entry-edit',
            entryId: entry.id, entryRevision: entry.revision, bookRevision: entry.bookRevision, scopeRevision: snapshot.scopeRevision, instructions: 'Make her patient.' } });
        const queued = multihog.queueUtilityRun(input);
        const frozen = multihog.getUtilityRun(queued.runId);
        expect(frozen.messages[1].content).toContain('[CORE]\nOverview: Brave captain.\n[/CORE]');
        expect(frozen.inputRevisions.npcEntry).toMatchObject({ id: entry.id, revision: entry.revision });
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'forged-npc', intent: { ...input.intent, content: 'Forged browser body' } })).toThrow(expect.objectContaining({ code: 'INVALID_NPC_EDIT_INTENT' }));
        const provider = { async *dispatch() { yield { type: 'delta', text: 'Patient captain.' }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { bio: 'Patient captain.' } });
        expect(lore.readEntries([entry.id])[0].renderedCore).toBe('Brave captain.');
    });

    function npcCreationRequest(bookName = 'New NPCs') {
        const destination = chats.readNpcCreationTarget({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, bookName });
        return { chatId: chat.chatId, expectedChatRevision: chat.revision, destination, mutationId: 'npc-create',
            draft: { name: 'Captain Sera', fields: { Overview: 'Brave captain.' }, content: '', keywords: ['Sera', 'Captain Sera'] } };
    }

    function npcGenerationRequest(mode = 'freeform', overrides = {}) {
        return { ...moduleRequest(), callerId: `panel-npc-${mode}`, purpose: 'NPC Creator', expectedTrackerRevision: 0,
            intent: { kind: `npc-${mode}`, name: 'Tarin', concept: 'An honest merchant.', ...(mode === 'archetype' ? { archetype: 'Rival' } : {}) }, ...overrides };
    }

    function npcOutput(run, name = 'Tarin') {
        return { name, content: `[CORE]\n${run.policy.sectionHeaders.map(header => `${header}:\nGrounded lasting identity.`).join('\n\n')}\n[/CORE]`, keywords: [name] };
    }

    test.each(['freeform', 'archetype'])('NPC %s freezes committed context and returns a structured preview without state or lore writes', async mode => {
        const seeded = npcEditorFixture();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'npc-inactive', operations: [{ op: 'create', book: 'Campaign NPCs', category: 'NPC',
            label: 'Inactive Captain', keys: ['Captain'], content: 'SECRET_INACTIVE_BODY' }] });
        lore.saveScopeState({ scopeId: chat.chatId, state: { activeRouterKeys: [seeded.read.entryId] }, expectedRevision: lore.getScopeState(chat.chatId).revision, mutationId: 'npc-active' });
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'npc-context', operations: [{ type: 'set', path: 'currentMemo', value: 'COMMITTED_NPC_MEMO' },
                { type: 'set', path: 'playerCharacter', value: { name: 'Cormac', bio: 'Player identity.' } }] });
        const input = npcGenerationRequest(mode, { expectedTrackerRevision: 1 });
        const queued = multihog.queueUtilityRun(input);
        const frozen = multihog.getUtilityRun(queued.runId);
        expect(frozen.messages[1].content).toContain('COMMITTED_NPC_MEMO');
        expect(frozen.messages[1].content).toContain('Inactive Captain');
        expect(frozen.messages[1].content).toContain('Brave captain');
        expect(frozen.messages[1].content).not.toContain('SECRET_INACTIVE_BODY');
        expect(frozen.policy.forbiddenNames).toEqual(expect.arrayContaining(['Sera', 'Inactive Captain', 'Cormac']));
        expect(frozen.policy.sectionHeaders).not.toContain('Combat Profile');
        expect(frozen.inputRevisions.npcScope.id).toBe(chat.chatId);
        const npc = npcOutput(frozen);
        const provider = { async *dispatch() { yield { type: 'delta', text: JSON.stringify(npc) }; yield { type: 'done', finishReason: 'stop' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { npc } });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(2);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').revision).toBe(1);
    });

    test('NPC library adaptation resolves one authoritative record and cannot accept forged browser source content', () => {
        const library = multihog.commitNpcLibrary({ expectedRevision: 0, mutationId: 'npc-library-fixture', operations: [
            { op: 'create', name: 'Tarin', content: '[CORE]AUTHORITATIVE_LIBRARY_BODY[/CORE]\nOld campaign chronology', keys: ['Tarin'] },
        ] });
        const source = { type: 'library', id: library.records[0].id };
        const input = npcGenerationRequest('adapt', { expectedGlobalRevision: 1, intent: { kind: 'npc-adapt', source } });
        const queued = multihog.queueUtilityRun(input);
        const frozen = multihog.getUtilityRun(queued.runId);
        expect(frozen.messages[1].content).toContain('AUTHORITATIVE_LIBRARY_BODY');
        expect(frozen.messages[1].content).not.toContain('Old campaign chronology');
        expect(readNpcSource(multihog.database, directories.root, source)).toEqual({ name: 'Tarin', content: '[CORE]AUTHORITATIVE_LIBRARY_BODY[/CORE]', keywords: ['Tarin'] });
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'forged-npc-source', intent: { ...input.intent, source: { ...source, content: 'Browser body' } } })).toThrow(expect.objectContaining({ code: 'INVALID_NPC_GENERATION_INTENT' }));
        expect(() => readNpcSource(multihog.database, directories.root, { type: 'library', id: 'missing' })).toThrow();
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'stale-npc-library', expectedGlobalRevision: 0 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });

    test('NPC native minimal review freezes inspected card text and rejects changed or forged native bodies', () => {
        const directory = path.join(directories.root, 'characters'); fs.mkdirSync(directory);
        const image = fs.readFileSync(new URL('../public/img/user-default.png', import.meta.url));
        const write = description => fs.writeFileSync(path.join(directory, 'tarin.png'), writeCharacterCard(image,
            JSON.stringify({ data: { name: 'Tarin', description, personality: 'Honest' } })));
        write('ORIGINAL_NATIVE_NPC');
        const reference = chats.resolveBiographyCharacter({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'npc-native-reference', externalKey: 'tarin.png' });
        const input = npcGenerationRequest('minimal-review', { intent: { kind: 'npc-minimal-review', source: { type: 'native', ownerId: reference.id, checksum: reference.checksum } } });
        const queued = multihog.queueUtilityRun(input);
        expect(multihog.getUtilityRun(queued.runId).messages[1].content).toContain('ORIGINAL_NATIVE_NPC');
        write('CHANGED_NATIVE_NPC');
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'changed-npc-native' })).toThrow(expect.objectContaining({ code: 'CHARACTER_CARD_REVISION_CONFLICT' }));
        expect(multihog.getUtilityRun(queued.runId).messages[1].content).not.toContain('CHANGED_NATIVE_NPC');
    });

    test('NPC output validation rejects tag fallback, missing identity sections, duplicates, macros and partial CORE blocks', () => {
        const queued = multihog.queueUtilityRun(npcGenerationRequest());
        const frozen = multihog.getUtilityRun(queued.runId);
        const valid = npcOutput(frozen);
        expect(parseGeneratedNpc(JSON.stringify(valid), frozen.policy)).toEqual(valid);
        for (const invalid of ['[[NPC: Tarin | Merchant | Tarin]]', JSON.stringify({ ...valid, content: '[CORE]Merchant[/CORE]' }),
            JSON.stringify({ ...valid, content: valid.content.replace('[/CORE]', '') }), JSON.stringify({ ...valid, name: 'Different' }),
            JSON.stringify({ ...valid, content: valid.content.replace('Grounded', '{{user}}') }), JSON.stringify({ ...valid, keywords: ['Other'] })]) {
            expect(() => parseGeneratedNpc(invalid, frozen.policy)).toThrow(expect.objectContaining({ code: 'INVALID_NPC_OUTPUT' }));
        }
        expect(() => parseGeneratedNpc(JSON.stringify(valid), { ...frozen.policy, forbiddenNames: ['TARIN'] })).toThrow(expect.objectContaining({ code: 'INVALID_NPC_OUTPUT' }));
    });

    test.each(['minimal-review', 'adapt'])('NPC %s executes after restart with strict output and a structured-output fallback', async mode => {
        const library = multihog.commitNpcLibrary({ expectedRevision: 0, mutationId: 'npc-fallback-library', operations: [
            { op: 'create', name: 'Tarin', content: '[CORE]Honest merchant, custom source prose.[/CORE]', keys: ['Tarin'] },
        ] });
        const queued = multihog.queueUtilityRun(npcGenerationRequest(mode, { expectedGlobalRevision: 1,
            intent: { kind: `npc-${mode}`, source: { type: 'library', id: library.records[0].id } } }));
        const frozen = multihog.getUtilityRun(queued.runId);
        const npc = mode === 'minimal-review' ? { name: 'Tarin', content: '[CORE]Honest merchant, custom source prose.[/CORE]', keywords: ['Tarin'] } : npcOutput(frozen);
        multihog.close(); multihog = new MultihogRepository(directories.root);
        let attempts = 0;
        const provider = { async *dispatch(request) {
            attempts++;
            if (request.responseFormat) throw new Error('Structured schema unsupported');
            yield { type: 'delta', text: JSON.stringify(npc) }; yield { type: 'done', finishReason: 'stop' };
        } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(attempts).toBe(2);
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { npc, structuredFallback: true } });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').revision).toBe(0);
        expect(lore.listScopeBooks(chat.chatId)).toEqual([]);
    });

    test('truncated NPC output cannot produce a successful preview or trigger a text fallback', async () => {
        const queued = multihog.queueUtilityRun(npcGenerationRequest());
        let attempts = 0;
        const provider = { async *dispatch() {
            attempts++; yield { type: 'delta', text: '{"name":"Tarin","content":"[CORE]Partial' }; yield { type: 'done', finishReason: 'length' };
        } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId).status).not.toBe('succeeded');
        expect(multihog.getUtilityRun(queued.runId).output?.npc).toBeUndefined();
        expect(attempts).toBe(1);
        expect(lore.listScopeBooks(chat.chatId)).toEqual([]);
    });

    test('NPC creation atomically creates, activates and initializes relationships with idempotent retries', () => {
        const input = npcCreationRequest();
        const result = multihog.createNpcEntry(input, lore);
        expect(multihog.createNpcEntry(input, lore)).toEqual(result);
        expect(result.entryId).toMatch(/^NPC:\d+$/);
        expect(lore.readEntries([result.entryId])[0].entry.content).toBe(input.draft.content);
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toEqual([result.entryId]);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.npcRelationshipValues[result.entryId]).toEqual({ friendship: 0, affection: 0 });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(() => multihog.createNpcEntry({ ...input, mutationId: 'changed-retry', draft: { ...input.draft, name: 'Other' } }, lore)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });

    test('NPC creation rejects shared and foreign books, stale tracker/global state and campaign-wide duplicates', () => {
        const { snapshot } = npcEditorFixture();
        const input = npcCreationRequest(snapshot.entry.book);
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'creation-tracker-change', operations: [{ type: 'set', path: 'currentMemo', value: 'Changed' }] });
        expect(() => multihog.createNpcEntry(input, lore)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        const duplicate = npcCreationRequest(snapshot.entry.book);
        duplicate.draft.name = ' SERA ';
        expect(() => multihog.createNpcEntry(duplicate, lore)).toThrow(expect.objectContaining({ code: 'NPC_ALREADY_EXISTS' }));
        lore.attachBookToScope('other-campaign', snapshot.entry.book);
        expect(() => chats.readNpcCreationTarget({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            bookName: snapshot.entry.book })).toThrow(expect.objectContaining({ code: 'NPC_BOOK_SHARED' }));
        lore.commitEntries({ scopeId: 'foreign', mutationId: 'foreign-book', operations: [{ op: 'create', book: 'Foreign', label: 'Stranger', category: 'NPC' }] });
        expect(() => chats.readNpcCreationTarget({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            bookName: 'Foreign' })).toThrow(expect.objectContaining({ code: 'NPC_BOOK_UNAVAILABLE' }));
    });

    test('omitted NPC destination skips foreign "NPCs" books, allocates a unique scoped book, and resolves it on subsequent opens', () => {
        lore.commitEntries({ scopeId: 'other-campaign', mutationId: 'other-npcs', operations: [
            { op: 'create', book: 'NPCs', label: 'Other Stranger', category: 'NPC' },
        ] });
        expect(() => chats.readNpcCreationTarget({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            bookName: 'NPCs' })).toThrow(expect.objectContaining({ code: 'NPC_BOOK_UNAVAILABLE' }));
        const destination = chats.readNpcCreationTarget({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            bookName: null });
        expect(destination.book).toEqual({ id: null, name: 'NPCs (2)', revision: 0 });
        const created = multihog.createNpcEntry({
            chatId: chat.chatId,
            expectedChatRevision: chat.revision,
            destination,
            mutationId: 'npc-create-unique',
            draft: { name: 'Captain Sera', fields: { Overview: 'Brave captain.' }, content: '', keywords: ['Sera'] },
        }, lore);
        expect(created.ok).toBe(true);
        expect(lore.listScopeBooks(chat.chatId)).toEqual(['NPCs (2)']);
        expect(lore.listScopeBooks('other-campaign')).toEqual(['NPCs']);
        const reopened = chats.readNpcCreationTarget({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            bookName: null });
        expect(reopened.book).toMatchObject({ name: 'NPCs (2)', revision: 2 });
        expect(reopened.book.id).toEqual(expect.any(Number));
    });

    test('invalid NPC creation and a failed component write leave no partial book, activation, history or receipt', () => {
        const input = npcCreationRequest();
        expect(() => multihog.createNpcEntry({ ...input, draft: { ...input.draft, fields: {}, content: '' } }, lore)).toThrow(expect.objectContaining({ code: 'INVALID_NPC_DRAFT' }));
        multihog.database.exec(`CREATE TRIGGER fail_npc_tracker BEFORE INSERT ON multihog_components
            WHEN NEW.component_name = 'tracker' BEGIN SELECT RAISE(ABORT, 'Injected NPC tracker failure'); END;`);
        expect(() => multihog.createNpcEntry(input, lore)).toThrow('Injected NPC tracker failure');
        expect(lore.listScopeBooks(chat.chatId)).toEqual([]);
        expect(lore.getScopeState(chat.chatId)).toEqual({ value: {}, revision: 0 });
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        multihog.database.exec('DROP TRIGGER fail_npc_tracker');
        expect(multihog.createNpcEntry(input, lore).ok).toBe(true);
    });

    test('NPC creation acknowledgement survives restart and configuration changes invalidate unopened approvals', () => {
        const input = npcCreationRequest();
        const result = multihog.createNpcEntry(input, lore);
        multihog.close(); chats.close(); lore.close(); app.close();
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
        expect(multihog.createNpcEntry(input, lore)).toEqual(result);
        expect(lore.getScopeState(chat.chatId).value.activeRouterKeys).toContain(result.entryId);
        const another = npcCreationRequest('Another NPC book');
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 0,
            mutationId: 'creation-global-change', operations: [{ type: 'set', path: 'debugMode', value: true }] });
        expect(() => multihog.createNpcEntry({ ...another, mutationId: 'npc-other-create' }, lore)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lore.listScopeBooks(chat.chatId)).toEqual(['New NPCs']);
    });

    test('NPC approval replaces one content row, preserves unknown fields and is idempotent', () => {
        const { read, commit } = npcEditorFixture();
        const before = lore.readEntries([read.entryId])[0].entry;
        const result = chats.commitNpcEditorEntry(commit, lore);
        expect(result.entry.content).toBe(commit.content);
        expect(result.entry.revision).toBe(commit.expectedEntryRevision + 1);
        expect(chats.commitNpcEditorEntry(commit, lore)).toEqual(result);
        const after = lore.readEntries([read.entryId])[0].entry;
        expect(after.extensions).toEqual(before.extensions);
        expect(after.unknown).toBe('preserve');
        expect(after.key).toEqual(before.key); expect(after.keysecondary).toEqual(before.keysecondary);
        expect(() => chats.commitNpcEditorEntry({ ...commit, mutationId: 'stale-npc-edit' }, lore)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        changeLoreHistory(lore, 'undo', chat.chatId);
        expect(lore.readEntries([read.entryId])[0].entry.content).toBe(before.content);
    });

    test('NPC editor rejects wrong scope, missing token and shared books', () => {
        const { read, commit, snapshot } = npcEditorFixture();
        expect(() => chats.readNpcEditorEntry({ ...read, loadToken: undefined })).toThrow();
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Other', mutationId: 'npc-other-chat' });
        expect(() => chats.readNpcEditorEntry({ ...read, chatId: other.chatId, expectedRevision: other.revision, loadToken: other.loadToken })).toThrow(expect.objectContaining({ code: 'NPC_ENTRY_UNAVAILABLE' }));
        lore.attachBookToScope(other.chatId, snapshot.entry.book);
        expect(() => chats.commitNpcEditorEntry(commit, lore)).toThrow(expect.objectContaining({ code: 'NPC_BOOK_SHARED' }));
    });

    test('applying an AI preview updates both card fields and chronicle in durable lore', () => {
        const { read, commit, snapshot } = npcEditorFixture();
        const preview = { ...commit, fields: undefined, fullEntry: true, content: 'Patient chronicle.' };
        expect(() => chats.commitNpcEditorEntry(preview, lore)).toThrow(expect.objectContaining({ code: 'INVALID_NPC_EDIT_BODY' }));
        expect(chats.readNpcEditorEntry(read)).toEqual(snapshot);

        const result = chats.commitNpcEditorEntry({
            ...preview, content: '[CORE]\nOverview: Patient captain.\nAppearance: Blue coat.\n[/CORE]\n\nPatient chronicle.',
        }, lore);
        const fields = [{ key: 'Overview', value: 'Patient captain.' }, { key: 'Appearance', value: 'Blue coat.' }];
        expect(result.entry).toMatchObject({ fields, content: 'Patient chronicle.' });
        expect(chats.readNpcEditorEntry(read).entry.fields).toEqual(fields);
        const [record] = lore.readEntries([read.entryId]);
        expect(record.renderedCore).toBe('Overview: Patient captain.\nAppearance: Blue coat.');
        expect(record.entry.content).toBe('Patient chronicle.');
    });

    test('NPC AI edits recover the latest legacy profile and keep only narrative in the chronicle', () => {
        const { read, commit } = npcEditorFixture();
        const profile = (age, strength) => [
            `Species: Human, female, ${age} years old`, 'Body: Pale eyes.', 'Worn Equipment: Blue coat.',
            'Personality: Quiet.', 'Brief Background: Miller.', 'Habits/Behaviors: Feeds the wheel.',
            `Strengths: ${strength}`, 'Flaws: Bound to the wheel.',
        ].join('\n');
        const note = '[Day 1, 11:05 AM] The pond answers her directly.';
        const older = profile(19, 'Remembers the paths.');
        const latest = profile(20, 'Knows what the pond wants.');
        const updated = chats.commitNpcEditorEntry({
            ...commit, fields: { Species: 'Human, female' }, content: [older, latest, note].join('\n\n'),
        }, lore);
        const entry = updated.entry;
        const input = moduleRequest({ callerId: 'panel-npc-ai-edit', purpose: 'NPC Entry Editor', intent: {
            kind: 'npc-entry-edit', entryId: read.entryId, entryRevision: entry.revision,
            bookRevision: entry.bookRevision, scopeRevision: updated.scopeRevision, instructions: 'Give her a new coat.',
        } });
        const queued = multihog.queueUtilityRun(input);
        const prompt = multihog.getUtilityRun(queued.runId).messages[1].content;
        expect(prompt).toContain(`[CORE]\n${latest}\n[/CORE]\n\n${note}`);
        expect(prompt).not.toContain(older);

        const result = chats.commitNpcEditorEntry({ ...commit, fields: undefined, mutationId: 'npc-full-edit', fullEntry: true,
            expectedEntryRevision: entry.revision, expectedBookRevision: entry.bookRevision, expectedScopeRevision: updated.scopeRevision,
            content: `[CORE]\n${latest.replace('Blue coat.', 'Red coat.')}\n[/CORE]\n\n${latest}\n\n${note}`,
        }, lore);
        expect(result.entry.content).toBe(note);
        expect(result.entry.renderedCore).toContain('Species: Human, female, 20 years old');
        expect(result.entry.renderedCore).toContain('Worn Equipment: Red coat.');
    });

    test('injected failure rolls back NPC content, revisions, history and receipts together', () => {
        const { read, commit, snapshot } = npcEditorFixture();
        const history = lore.listHistory(chat.chatId);
        chats.testHooks.beforeCommit = () => { throw new Error('Injected NPC write failure'); };
        expect(() => chats.commitNpcEditorEntry(commit, lore)).toThrow('Injected NPC');
        chats.testHooks.beforeCommit = undefined;
        expect(chats.readNpcEditorEntry(read)).toEqual(snapshot);
        expect(lore.listHistory(chat.chatId)).toEqual(history);
        expect(chats.commitNpcEditorEntry(commit, lore).entry.content).toBe(commit.content);
    });

    test('NPC committed edits and idempotency receipts survive repository restart', () => {
        const { read, commit } = npcEditorFixture();
        const result = chats.commitNpcEditorEntry(commit, lore);
        multihog.close(); chats.close(); lore.close(); app.close();
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
        expect(chats.readNpcEditorEntry(read).entry.content).toBe(commit.content);
        expect(chats.commitNpcEditorEntry(commit, lore)).toEqual(result);
    });

    test('Player Card edit freezes the committed card, not browser prose, and returns a preview only', async () => {
        const card = { name: 'Sera', bio: 'Original card prose.', customExtension: { keep: true } };
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'player-card-base', operations: [{ type: 'set', path: 'playerCharacter', value: card }] });
        const input = biographyRequest({ callerId: 'panel-pc-ai-edit', purpose: 'Player Card Editor', expectedTrackerRevision: 1,
            intent: { kind: 'player-card-edit', instructions: 'Make her patient.' } });
        const queued = multihog.queueUtilityRun(input);
        const frozen = multihog.getUtilityRun(queued.runId);
        expect(frozen.messages[1].content).toContain('Original card prose.');
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'forged-player-card', intent: { ...input.intent, bio: 'Forged browser card' } })).toThrow(expect.objectContaining({ code: 'INVALID_BIOGRAPHY_INTENT' }));
        const provider = { async *dispatch() { yield { type: 'delta', text: 'Sera is patient.' }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { bio: 'Sera is patient.' } });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.playerCharacter).toEqual(card);
    });

    test('Player Card edit rejects an absent committed card before queueing', () => {
        expect(() => multihog.queueUtilityRun(biographyRequest({ callerId: 'panel-pc-ai-edit', purpose: 'Player Card Editor',
            intent: { kind: 'player-card-edit', instructions: 'Change her.' } }))).toThrow(expect.objectContaining({ code: 'INVALID_BIOGRAPHY_INTENT' }));
        expect(multihog.getStatus().utilityRuns).toBe(0);
    });

    test('biography freezes committed tracker and validates the result without saving a card', async () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'biography-memo', operations: [{ type: 'set', path: 'currentMemo', value: '[CHARACTER]Sera: brave[/CHARACTER]' }] });
        const queued = multihog.queueUtilityRun(biographyRequest({ expectedTrackerRevision: 1 }));
        const frozen = multihog.getUtilityRun(queued.runId);
        expect(frozen.messages[1].content).toContain('Sera: brave');
        expect(frozen.inputRevisions.tracker).toBe(1);
        const bio = frozen.policy.sectionHeaders.map(header => `${header}:\nGrounded character prose.`).join('\n\n');
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.getUtilityRun(queued.runId).messages).toEqual(frozen.messages);
        const provider = { async *dispatch() { yield { type: 'delta', text: bio }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { bio } });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').revision).toBe(1);
    });

    test.each([{ expectedTrackerRevision: undefined }, { expectedTrackerRevision: 1 }, { messages: [{ role: 'user', content: 'forged memo' }] }])('biography rejects missing or stale context %j', extra => {
        expect(() => multihog.queueUtilityRun(biographyRequest(extra))).toThrow();
        expect(multihog.getStatus().utilityRuns).toBe(0);
    });

    test('native import resolves an immutable metadata-only reference and rejects a changed card', () => {
        const directory = path.join(directories.root, 'characters'); fs.mkdirSync(directory);
        const image = fs.readFileSync(new URL('../public/img/user-default.png', import.meta.url));
        const write = description => fs.writeFileSync(path.join(directory, 'sera.png'), writeCharacterCard(image,
            JSON.stringify({ data: { name: 'Sera', description, personality: 'Brave' } })));
        write('Original native description');
        const referenceRequest = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, mutationId: 'native-reference', externalKey: 'sera.png' };
        const reference = chats.resolveBiographyCharacter(referenceRequest);
        expect(Object.keys(reference).sort()).toEqual(['checksum', 'id', 'name']);
        expect(chats.resolveBiographyCharacter(referenceRequest)).toEqual(reference);
        const input = biographyRequest({ callerId: 'character-creator-pc-import-minimal', intent: { kind: 'pc-import-minimal', ownerId: reference.id, cardChecksum: reference.checksum, wordCount: 'same' } });
        const queued = multihog.queueUtilityRun(input);
        expect(multihog.getUtilityRun(queued.runId).messages[1].content).toContain('Original native description');
        write('Changed native description');
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'changed-native' })).toThrow(expect.objectContaining({ code: 'CHARACTER_CARD_REVISION_CONFLICT' }));
        expect(multihog.getUtilityRun(queued.runId).messages[1].content).not.toContain('Changed native description');
        expect(() => chats.resolveBiographyCharacter({ ...referenceRequest, mutationId: 'bad-reference', externalKey: '../sera.png' })).toThrow();
        expect(() => chats.resolveBiographyCharacter({ ...referenceRequest, mutationId: 'no-token', loadToken: undefined })).toThrow();
        expect(() => chats.resolveBiographyCharacter({ ...referenceRequest, mutationId: 'stale-reference', expectedRevision: chat.revision + 1 })).toThrow();
    });

    test.each(['Malformed prose without sections', 'Personality:\n{{char}} remains unresolved.'])('malformed biography never becomes an acknowledged result', async text => {
        const queued = multihog.queueUtilityRun(biographyRequest());
        const provider = { async *dispatch() { yield { type: 'delta', text }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'waiting_retry', output: null, error: { code: 'INVALID_BIOGRAPHY_OUTPUT' } });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').revision).toBe(0);
    });

    test('stock intent freezes campaign context and explicit draft across restart and later changes', async () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'campaign-stock', operations: [{ type: 'set', path: 'stockPrompts', value: { time_24h: 'Committed campaign time.' } }] });
        const input = moduleRequest({ expectedCampaignRevision: 1,
            intent: { kind: 'stock-module-edit', target: 'time_24h', description: 'Clarify time.', draft: 'Unsaved editor time {{user}}.' } });
        const queued = multihog.queueUtilityRun(input);
        const frozen = multihog.getUtilityRun(queued.runId);
        expect(frozen.messages[1].content).toContain('Unsaved editor time {{user}}.');
        expect(frozen.inputRevisions).toMatchObject({ campaignConfig: 1, globalConfig: 0 });
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config', expectedRevision: 1,
            mutationId: 'new-campaign-stock', operations: [{ type: 'set', path: 'stockPrompts', value: { time_24h: 'Changed later.' } }] });
        expect(multihog.queueUtilityRun(input)).toEqual(queued);
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'stale-stock' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.getUtilityRun(queued.runId).messages).toEqual(frozen.messages);
        const provider = { async *dispatch() { yield { type: 'delta', text: 'Revised time {{user}}.' }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ chatId: chat.chatId, status: 'succeeded', output: { prompt: 'Revised time {{user}}.' } });
        expect(multihog.getComponent('campaign', chat.chatId, 'campaign-config').value.stockPrompts.time_24h).toBe('Changed later.');
    });

    test('custom edit validates the global target and permits only a revision of the same tag', async () => {
        const field = { tag: 'TRUST', label: 'Trust', icon: '🤝', prompt: 'Track signed trust.', template: 'Trust: ((BARREL)) -20/100', enabled: false, extension: { keep: true } };
        multihog.commitCustomModules({ expectedGlobalRevision: 0, mutationId: 'custom-field-base',
            operations: [{ type: 'create', scope: 'global', enabled: false,
                field: { tag: field.tag, label: field.label, icon: field.icon, prompt: field.prompt, template: field.template } }] });
        const originalCatalog = multihog.bootstrap().global;
        const input = moduleRequest({ callerId: 'ui-custom-module-ai', purpose: 'Custom Module Editor', expectedGlobalRevision: 1,
            intent: { kind: 'custom-module-edit', target: 'TRUST', description: 'Improve label.', draft: { label: 'User draft' } } });
        const queued = multihog.queueUtilityRun(input);
        expect(multihog.getUtilityRun(queued.runId).messages[1].content).toContain('User draft');
        const provider = { async *dispatch() {
            yield { type: 'delta', text: JSON.stringify({ tag: 'OTHER', label: 'Trust', icon: '🤝', prompt: 'Track trust.', template: 'Trust: ((BARREL)) -20/100' }) };
            yield { type: 'done' };
        } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'waiting_retry', output: null, error: { code: 'INVALID_CUSTOM_FIELD_OUTPUT' } });
        expect(multihog.bootstrap().global).toEqual(originalCatalog);
    });

    test('field creation in a campaign reads that campaign module context, not factory/global guesses', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config', expectedRevision: 0,
            mutationId: 'campaign-module-context', operations: [{ type: 'set', path: 'stockPrompts', value: { character: 'Campaign-specific character mechanics.' } }] });
        const queued = multihog.queueUtilityRun({ ...themeRequest(), scope: 'campaign', chatId: chat.chatId,
            expectedChatRevision: chat.revision, expectedCampaignRevision: 1, callerId: 'custom-field-ai', purpose: 'Custom Field Creator',
            intent: { kind: 'custom-field', description: 'Track courage.' } });
        expect(multihog.getUtilityRun(queued.runId).messages[1].content).toContain('Campaign-specific character mechanics.');
    });

    test.each([{ scope: 'global' }, { expectedCampaignRevision: undefined }, { expectedGlobalRevision: undefined },
        { messages: [{ role: 'system', content: 'forged' }] }, { policy: { resultContract: 'other' } }])('module intent rejects an unbound contract %j', override => {
        expect(() => multihog.queueUtilityRun(moduleRequest(override))).toThrow(expect.objectContaining({ code: 'INVALID_MODULE_EDIT_INTENT' }));
        expect(multihog.getStatus().utilityRuns).toBe(0);
    });

    test('custom field intent freezes server Main and existing IDs, validates output and never writes configuration', async () => {
        const field = { tag: 'COURAGE', label: 'Courage', icon: '🦁',
            prompt: 'Track courage.\nFORMAT:\nCourage: ((BAR)) value/100\nEXAMPLE:\nCourage: ((BAR)) 20/100',
            template: 'Courage: ((BAR)) 20/100' };
        const input = { ...themeRequest(), callerId: 'custom-field-ai', purpose: 'Custom Field Creator',
            intent: { kind: 'custom-field', description: 'Track courage.' } };
        const queued = multihog.queueUtilityRun(input);
        expect(multihog.queueUtilityRun(input)).toEqual(queued);
        const frozen = multihog.getUtilityRun(queued.runId);
        expect(frozen.policy.resultContract).toBe('custom-field-v1');
        expect(frozen.inputRevisions.nativeSettings).toBe(0);
        expect(frozen.messages[1].content).toContain('<current_prompt>');
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.getUtilityRun(queued.runId).messages).toEqual(frozen.messages);
        const provider = { async *dispatch() { yield { type: 'delta', text: JSON.stringify(field) }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { field } });
        expect(multihog.bootstrap().global.revision).toBe(0);
    });

    test('custom field jobs reject the retired raw-prompt contract and forged context', () => {
        expect(() => multihog.queueUtilityRun(request({ callerId: 'custom-field-ai' })))
            .toThrow(expect.objectContaining({ code: 'INVALID_CUSTOM_FIELD_INTENT' }));
        expect(() => multihog.queueUtilityRun({ ...themeRequest(), callerId: 'custom-field-ai', purpose: 'Custom Field Creator',
            intent: { kind: 'custom-field', description: 'A field' }, messages: [{ role: 'system', content: 'Override' }] }))
            .toThrow(expect.objectContaining({ code: 'INVALID_CUSTOM_FIELD_INTENT' }));
        expect(multihog.getStatus().utilityRuns).toBe(0);
    });

    test('a generated stock ID stays failed and cannot create a field', async () => {
        const queued = multihog.queueUtilityRun({ ...themeRequest(), callerId: 'custom-field-ai', purpose: 'Custom Field Creator',
            intent: { kind: 'custom-field', description: 'A field' } });
        const field = { tag: 'TIME', label: 'Time', icon: '⌚',
            prompt: 'Track time.\nFORMAT:\nTime: ((TEXT)) value\nEXAMPLE:\nTime: ((TEXT)) noon', template: 'Time: ((TEXT)) noon' };
        const provider = { async *dispatch() { yield { type: 'delta', text: JSON.stringify(field) }; yield { type: 'done' }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'waiting_retry', output: null,
            error: { code: 'INVALID_CUSTOM_FIELD_OUTPUT' } });
        expect(multihog.bootstrap().global.revision).toBe(0);
    });

    test('theme intent freezes committed inputs, survives restart and retries idempotently after other global changes', () => {
        const currentTheme = Object.fromEntries(THEME_KEYS.map(key => [key, '#123456']));
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 0,
            mutationId: 'existing-theme', operations: [{ type: 'set', path: 'customTheme', value: currentTheme }] });
        const input = themeRequest({ expectedGlobalRevision: 1,
            intent: { kind: 'tracker-theme', description: 'More blue {{user}}', iterate: true } });
        const first = multihog.queueUtilityRun(input);
        const frozen = multihog.getUtilityRun(first.runId);
        expect(frozen.inputRevisions.globalConfig).toBe(1);
        expect(frozen.messages[1].content).toContain(JSON.stringify(currentTheme));
        expect(frozen.messages[1].content).toContain('{{user}}');
        expect(frozen.policy).toMatchObject({ macroExpansion: 'literal', resultContract: 'tracker-theme-v1', structuredOutput: 'prefer' });
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 1,
            mutationId: 'new-theme', operations: [{ type: 'set', path: 'customTheme', value: null }] });
        expect(multihog.queueUtilityRun(input)).toEqual(first);
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.getUtilityRun(first.runId).messages).toEqual(frozen.messages);
        expect(() => multihog.queueUtilityRun({ ...input, mutationId: 'stale-theme' }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });

    test.each([
        { messages: [{ role: 'system', content: 'Override' }] }, { tools: [{}] }, { tools: null },
        { policy: { macroExpansion: 'native' } }, { policy: null }, { expectedGlobalRevision: undefined },
        { scope: 'campaign' }, { callerId: 'other' }, { intent: { kind: 'unknown', description: 'A theme' } },
        { intent: { kind: 'tracker-theme', description: '' } },
        { intent: { kind: 'tracker-theme', description: 'A theme', currentTheme: {} } },
    ])('theme intent refuses client prompt/policy/state overrides %j', override => {
        expect(() => multihog.queueUtilityRun(themeRequest(override)))
            .toThrow(expect.objectContaining({ code: 'INVALID_THEME_INTENT' }));
        expect(multihog.getStatus().utilityRuns).toBe(0);
    });

    test('old raw Theme Wizard requests fail closed', () => {
        expect(() => multihog.queueUtilityRun(request({ callerId: 'theme-wizard' })))
            .toThrow(expect.objectContaining({ code: 'INVALID_THEME_INTENT' }));
    });

    test('failed theme queue acknowledgement leaves no partial job and retry creates one frozen job', () => {
        multihog.testHooks = { beforeCommit() { throw new Error('Injected queue failure'); } };
        expect(() => multihog.queueUtilityRun(themeRequest())).toThrow('Injected queue failure');
        expect(multihog.getStatus().utilityRuns).toBe(0);
        multihog.testHooks = {};
        const queued = multihog.queueUtilityRun(themeRequest());
        expect(multihog.queueUtilityRun(themeRequest())).toEqual(queued);
        expect(multihog.getStatus().utilityRuns).toBe(1);
    });

    test('invalid theme output stays in the durable retry boundary and never becomes success or global state', async () => {
        const queued = multihog.queueUtilityRun(themeRequest());
        const provider = { async *dispatch() {
            yield { type: 'delta', text: '{"--rt-custom-bg":"red; color:green"}' };
            yield { type: 'done' };
        } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'waiting_retry', output: null,
            error: { code: 'INVALID_THEME_OUTPUT' } });
        expect(multihog.bootstrap().global.revision).toBe(0);
    });

    test('a parseable but unterminated theme cannot trigger format fallback or become a durable result', async () => {
        const queued = multihog.queueUtilityRun(themeRequest());
        let dispatches = 0;
        const theme = Object.fromEntries(THEME_KEYS.map(key => [key, '#abcdef']));
        const provider = { async *dispatch() { dispatches++; yield { type: 'delta', text: JSON.stringify(theme) }; } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(dispatches).toBe(1);
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'waiting_retry',
            error: { code: 'UTILITY_OUTPUT_INCOMPLETE' }, output: null });
        expect(multihog.getComponent('global', 'current', 'global-config').revision).toBe(0);
    });

    test.each([
        ['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', 'PROVIDER_STREAM_INCOMPLETE'],
        ['data: not-json\n\n', 'PROVIDER_STREAM_INVALID'],
    ])('transport failure cannot be mistaken for schema incompatibility: %s', async (body, code) => {
        const queued = multihog.queueUtilityRun(themeRequest());
        let dispatches = 0;
        const provider = createProviderDispatcher({ directories, fetchImpl: async () => {
            dispatches++;
            return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
        } });
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(dispatches).toBe(1);
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'waiting_retry', output: null, error: { code } });
        expect(multihog.bootstrap().global.revision).toBe(0);
    });

    test('the utility worker validates and persists theme output, without writing global settings', async () => {
        const theme = Object.fromEntries(THEME_KEYS.map(key => [key, '#abcdef']));
        const queued = multihog.queueUtilityRun(themeRequest());
        const provider = { async *dispatch(payload) {
            expect(payload.responseFormat.json_schema.schema.required).toEqual(THEME_KEYS);
            yield { type: 'delta', text: '```json\n' + JSON.stringify(theme) + '\n```' };
            yield { type: 'done' };
        } };
        const coordinator = new GenerationCoordinator(multihog, { chats, directories, provider,
            readSecret: () => 'secret-value', pollIntervalMs: 1_000_000 });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', output: { theme, content: JSON.stringify(theme) } });
        expect(multihog.bootstrap().global.revision).toBe(0);
    });

    test.each(['not json', '[]', '{}', JSON.stringify({ '--rt-custom-bg': 'red' }),
        ...['red; color:green', 'url(https://example.test/pixel)', 'image-set("/pixel.png" 1x)',
            '-webkit-image-set("/pixel.png" 1x)', 'image("/pixel.png")', 'u\\72l(https://example.test)', 'red\nblue', '</style>', 'red/*comment*/']
            .map(value => JSON.stringify(Object.fromEntries(THEME_KEYS.map(key => [key, value]))))])
    ('rejects invalid theme output %s', content => {
        expect(() => parseGeneratedTheme(content)).toThrow(expect.objectContaining({ code: 'INVALID_THEME_OUTPUT' }));
    });

    test('queues idempotently and binds campaign and profile revisions', () => {
        const first = multihog.queueUtilityRun(request());
        const second = multihog.queueUtilityRun(request());
        expect(second).toEqual(first);
        expect(multihog.getUtilityRun(first.runId)).toMatchObject({
            callerId: 'test-utility', scope: 'campaign', chatId: chat.chatId, status: 'queued',
            inputRevisions: { chat: chat.revision, profile: profile.revision },
            profile: { id: profile.id, revision: profile.revision, secretRefs: { apiKey: 'api_key_openrouter' } },
        });
        expect(() => multihog.queueUtilityRun(request({ mutationId: 'stale-chat', expectedChatRevision: 99 })))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => multihog.queueUtilityRun(request({ mutationId: 'stale-profile', expectedProfileRevision: 99 })))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });

    test('executes through the normalized provider and persists the complete result', async () => {
        const queued = multihog.queueUtilityRun(request({
            tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
            policy: { providerStreaming: true, structuredOutput: 'prefer',
                jsonSchema: { type: 'object', properties: { answer: { type: 'string' } } } },
        }));
        const capture = {};
        const provider = {
            async *dispatch(providerRequest) {
                capture.request = providerRequest;
                yield { type: 'reasoning', text: 'checking' };
                yield { type: 'delta', text: '{"answer":' };
                yield { type: 'delta', text: '"yes"}' };
                yield { type: 'tool_call', id: 'call-1', name: 'lookup', arguments: '{"id":7}' };
                yield { type: 'done', finishReason: 'tool_calls' };
            },
        };
        const coordinator = new GenerationCoordinator(multihog, {
            chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000,
        });
        expect(coordinator.runOnce()).toBe(1);
        await coordinator.waitForIdle();
        const run = multihog.getUtilityRun(queued.runId);
        expect(run).toMatchObject({
            status: 'succeeded', attempts: 1,
            output: {
                content: '{"answer":"yes"}', reasoning: 'checking', finishReason: 'tool_calls',
                toolCall: { id: 'call-1', name: 'lookup', rawArguments: '{"id":7}' },
            },
        });
        expect(capture.request).toMatchObject({
            purpose: 'Test utility', runId: queued.runId, stream: true,
            responseFormat: { type: 'json_schema' },
        });
        expect(capture.request.secrets).toEqual({ apiKey: 'secret-value' });
        expect(multihog.getStatus()).toMatchObject({ utilityRuns: 1 });
    });

    test('persists declared template cleanup without expanding input macros or changing JSON keys', async () => {
        const queued = multihog.queueUtilityRun(request({
            messages: [{ role: 'user', content: '{{user}} remains literal' }],
            policy: { macroExpansion: 'literal', outputCleanup: 'template-persona', templatePersonaNames: ['Alice', 'Åke'] },
        }));
        let input;
        const provider = { async *dispatch(payload) {
            input = payload.messages;
            yield { type: 'delta', text: JSON.stringify({ Alice: "Give Alice's notes to Åke.", enabled: true, values: ['Alice', 3] }) };
            yield { type: 'done' };
        } };
        const coordinator = new GenerationCoordinator(multihog, {
            chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000,
        });
        coordinator.runOnce(); await coordinator.waitForIdle();
        expect(input).toEqual([{ role: 'user', content: '{{user}} remains literal' }]);
        const output = multihog.getUtilityRun(queued.runId).output.content;
        expect(JSON.parse(output)).toEqual({ Alice: "Give {{user}}'s notes to {{user}}.", enabled: true, values: ['{{user}}', 3] });
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.getUtilityRun(queued.runId).output.content).toBe(output);
    });

    test.each([
        { macroExpansion: 'native' }, { outputCleanup: 'guess' },
        { outputCleanup: 'template-persona', templatePersonaNames: [7] },
        { outputCleanup: 'template-persona', templatePersonaNames: Array(17).fill('Alice') },
        { outputCleanup: 'template-persona', templatePersonaNames: ['x'.repeat(129)] },
        { outputCleanup: 'none', templatePersonaNames: ['Alice'] },
    ])('rejects invalid utility cleanup policy %j before queuing', policy => {
        expect(() => multihog.queueUtilityRun(request({ policy }))).toThrow('Utility macro and output cleanup policy is invalid.');
        expect(multihog.getStatus().utilityRuns).toBe(0);
    });

    test('template normalization preserves Unicode boundaries, macros and quoted names', () => {
        expect(normalizeTemplatePersona('Åke, XÅke, ÅkeX; {{user}} user', ['Åke', 'user']))
            .toBe('{{user}}, XÅke, ÅkeX; {{user}} {{user}}');
        expect(JSON.parse(normalizeTemplateOutput(JSON.stringify({ 'A"B': 'A"B', nested: ['{{user}}'] }), ['A"B', 'user'])))
            .toEqual({ 'A"B': '{{user}}', nested: ['{{user}}'] });
    });

    test('retries failures four times without blocking the chat turn barrier', async () => {
        const queued = multihog.queueUtilityRun(request());
        const provider = { async *dispatch() { throw new Error('provider down'); } };
        for (let attempt = 1; attempt <= 4; attempt++) {
            const coordinator = new GenerationCoordinator(multihog, {
                chats, directories, provider, readSecret: () => 'secret-value', pollIntervalMs: 1_000_000,
            });
            expect(coordinator.runOnce()).toBe(1);
            await coordinator.waitForIdle();
            const run = multihog.getUtilityRun(queued.runId);
            if (attempt < 4) {
                expect(run.status).toBe('waiting_retry');
                multihog.database.prepare('UPDATE multihog_utility_runs SET next_attempt_at = 0 WHERE id = ?')
                    .run(run.id);
            }
        }
        expect(multihog.getUtilityRun(queued.runId)).toMatchObject({
            status: 'failed', attempts: 4,
            error: {
                code: 'UTILITY_GENERATION_FAILED',
                message: 'Utility generation failed unexpectedly; details withheld to protect credentials.',
            },
        });
        expect(multihog.getJobsStatus({ chatId: chat.chatId })).toMatchObject({
            generationReady: true, requiredPending: 0,
        });
    });

    test('redacts escaped credential echoes from persisted content, reasoning and tool arguments', async () => {
        const secret = 'credential-"\\-value';
        const queued = multihog.queueUtilityRun(request({ tools: [
            { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } },
        ] }));
        const provider = { async *dispatch() {
            yield { type: 'reasoning', text: 'echo ' + encodeURIComponent(secret) };
            yield { type: 'delta', text: 'echo ' + secret };
            yield { type: 'tool_call', id: 'call', name: 'lookup', arguments: JSON.stringify({ token: secret }) };
            yield { type: 'done', finishReason: 'tool_calls' };
        } };
        const coordinator = new GenerationCoordinator(multihog, {
            chats, directories, provider, readSecret: () => secret, pollIntervalMs: 1_000_000,
        });
        coordinator.runOnce(); await coordinator.waitForIdle();
        const run = multihog.getUtilityRun(queued.runId);
        expect(run.status).toBe('succeeded');
        expect(run.output.content).toBe('echo [redacted]');
        expect(run.output.reasoning).toBe('echo [redacted]');
        expect(run.output.toolCall.rawArguments).toBe('{"token":"[redacted]"}');
        expect(JSON.stringify(run)).not.toContain(JSON.stringify(secret).slice(1, -1));
    });

    test('does not persist secrets from untrusted provider exceptions', async () => {
        const secret = 'secret-value';
        const queued = multihog.queueUtilityRun(request());
        const provider = { async *dispatch() {
            const error = new Error(`Provider failed with ${secret}`);
            error.code = `LEAK_${secret}`;
            error.details = { authorization: secret };
            throw error;
        } };
        const coordinator = new GenerationCoordinator(multihog, {
            chats, directories, provider, readSecret: () => secret, pollIntervalMs: 1_000_000,
        });
        expect(coordinator.runOnce()).toBe(1);
        await coordinator.waitForIdle();
        const run = multihog.getUtilityRun(queued.runId);
        expect(run.error).toEqual({
            code: 'UTILITY_GENERATION_FAILED',
            message: 'Utility generation failed unexpectedly; details withheld to protect credentials.',
        });
        expect(JSON.stringify(run.error)).not.toContain(secret);
    });
});
