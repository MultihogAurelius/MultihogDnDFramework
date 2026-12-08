import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import {
    assertCampaignRegistryExhaustive,
    assertStateRegistryExhaustive,
    stateAuthorityForKey,
    CAMPAIGN_STATE_KEYS,
    MULTIHOG_COMPONENTS,
} from '../public/scripts/multihog/schema-registry.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogMutationReuseError, MultihogRevisionConflictError } from '../src/multihog/errors.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executePostTurnJob } from '../src/multihog/post-turn-executor.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { buildDefaultSettings } from '../public/scripts/extensions/multihog/src/state/defaults.js';

function makeDirectories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-first-party-'));
    const directories = {
        root,
        chats: path.join(root, 'chats'),
        groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'),
        worlds: path.join(root, 'worlds'),
    };
    for (const directory of Object.values(directories).slice(1)) fs.mkdirSync(directory, { recursive: true });
    return directories;
}

describe('first-party Multihog state', () => {
    let directories;
    let app;
    let chats;
    let lorebooks;
    let multihog;
    let chat;

    beforeEach(() => {
        directories = makeDirectories();
        app = new AppStateRepository(directories.root);
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        lorebooks = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chat = chats.createChat({
            kind: 'character', ownerKey: 'sera', name: 'Campaign', messages: [], mutationId: 'create-chat',
        });
        multihog = new MultihogRepository(directories.root);
    });

    afterEach(() => {
        multihog?.close();
        lorebooks?.close();
        chats?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test('starts first-party components empty and never imports legacy documents', () => {
        app.commitDocument({
            type: 'multihog-global', key: 'current', expectedRevision: 0, mutationId: 'legacy-global',
            value: { mustNotImport: true },
        });
        app.commitDocument({
            type: 'multihog-campaign', key: chat.chatId, expectedRevision: 0, mutationId: 'legacy-campaign',
            value: { currentMemo: 'must not import' },
        });
        const bootstrap = multihog.bootstrap(chat.chatId);
        expect(bootstrap.global).toMatchObject({ revision: 0, value: {} });
        for (const component of Object.values(bootstrap.campaign)) {
            expect(component).toMatchObject({ revision: 0, value: {} });
        }
        expect(fs.existsSync(path.join(directories.root, 'backups', 'user-state', 'user-state-pre-stage-1d.sqlite3'))).toBe(false);
    });

    test('stored component reads verify payloads instead of returning an empty recovery candidate', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'seed-verified',
            operations: [{ type: 'set', path: 'currentMemo', value: 'Acknowledged memo' }] });
        const original = multihog.database.prepare("SELECT payload, checksum FROM multihog_components WHERE component_name='tracker' AND scope_id=?").get(chat.chatId);
        for (const payload of ['{broken', '[]', 'null', '{"currentMemo":"changed outside the writer"}']) {
            const hash = payload.startsWith('{"') ? original.checksum : crypto.createHash('sha256').update(payload).digest('hex');
            // Simulate damaged storage; normal SQL writes already reject invalid JSON.
            multihog.database.exec('PRAGMA ignore_check_constraints=ON');
            multihog.database.prepare("UPDATE multihog_components SET payload=?,checksum=? WHERE component_name='tracker' AND scope_id=?")
                .run(payload, hash, chat.chatId);
            multihog.database.exec('PRAGMA ignore_check_constraints=OFF');
            expect(() => multihog.getStoredComponent('campaign', chat.chatId, 'tracker')).toThrow(expect.objectContaining({ code: 'COMPONENT_CORRUPT', status: 503 }));
            expect(() => multihog.getComponent('campaign', chat.chatId, 'tracker')).toThrow(expect.objectContaining({ code: 'COMPONENT_CORRUPT' }));
            expect(() => multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1,
                mutationId: 'must-not-overwrite', operations: [{ type: 'set', path: 'currentMemo', value: 'Replacement' }] }))
                .toThrow(expect.objectContaining({ code: 'COMPONENT_CORRUPT' }));
            expect(multihog.database.prepare("SELECT payload FROM multihog_components WHERE component_name='tracker' AND scope_id=?").get(chat.chatId).payload).toBe(payload);
        }
        multihog.database.prepare("UPDATE multihog_components SET payload=?,checksum=? WHERE component_name='tracker' AND scope_id=?")
            .run(original.payload, original.checksum, chat.chatId);
        expect(multihog.getStoredComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toBe('Acknowledged memo');
    });

    test('presentation sanitization never changes the canonical stored document', () => {
        const payload = JSON.stringify({ openaiModel: 'retired-model', customSystemPrompt: 'Retained prompt' });
        multihog.database.prepare(`INSERT INTO multihog_components VALUES ('global','current','global-config',1,?,?,?,?)`)
            .run(payload, crypto.createHash('sha256').update(payload).digest('hex'), 'fixture', Date.now());
        const stored = multihog.getStoredComponent('global', 'current', 'global-config');
        const display = multihog.getComponent('global', 'current', 'global-config');
        expect(stored.value.openaiModel).toBe('retired-model');
        expect(display.value.openaiModel).toBeUndefined();
        expect(display.value.customSystemPrompt).toBe('Retained prompt');
        display.value.customSystemPrompt = 'Local edit';
        expect(multihog.getStoredComponent('global', 'current', 'global-config').value.customSystemPrompt).toBe('Retained prompt');
        expect(stored.checksum).not.toBe(display.checksum);
    });

    test('assigns every default exactly one authority and rejects unknown or misplaced writes', () => {
        expect(assertStateRegistryExhaustive(Object.keys(buildDefaultSettings()))).toBe(true);
        expect(() => assertStateRegistryExhaustive(['futureUnclassifiedField'])).toThrow('Unassigned Multihog fields');
        expect(stateAuthorityForKey('currentMemo')).toBe('tracker');
        for (const [component, field] of [['tracker', 'enabled'], ['global-config', 'currentMemo'],
            ['tracker', 'activeRouterKeys'], ['tracker', 'memoHistory'], ['global-config', 'renderedViewActive'],
            ['tracker', 'futureUnclassifiedField']]) {
            expect(() => multihog.commitComponent({
                scope: component === 'global-config' ? 'global' : 'campaign',
                scopeId: component === 'global-config' ? 'current' : chat.chatId,
                component, expectedRevision: 0, mutationId: `bad-${component}-${field}`,
                operations: [{ type: 'set', path: field, value: true }],
            })).toThrow(expect.objectContaining({ code: 'FIELD_AUTHORITY_MISMATCH' }));
        }
        expect(multihog.bootstrap(chat.chatId).global.revision).toBe(0);
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.revision).toBe(0);
    });

    test('writes only one owning component and enforces optimistic revisions', () => {
        const before = multihog.bootstrap(chat.chatId);
        const result = multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: before.campaign[MULTIHOG_COMPONENTS.TRACKER].revision,
            mutationId: 'memo-change', operations: [{ type: 'set', path: 'currentMemo', value: 'Changed' }],
        });
        expect(result.value.currentMemo).toBe('Changed');
        expect(multihog.bootstrap(chat.chatId).history.memoHistory).toEqual([]);
        expect(multihog.bootstrap(chat.chatId).campaign[MULTIHOG_COMPONENTS.MAP].revision)
            .toBe(before.campaign[MULTIHOG_COMPONENTS.MAP].revision);
        expect(() => multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: before.campaign[MULTIHOG_COMPONENTS.TRACKER].revision,
            mutationId: 'stale-change', operations: [{ type: 'set', path: 'currentMemo', value: 'Stale' }],
        })).toThrow(MultihogRevisionConflictError);
    });

    test('resets configuration and active campaign atomically without changing other campaigns or scope ownership', () => {
        const other = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Other', messages: [], mutationId: 'other-chat' });
        for (const [scope, scopeId, component, path, value] of [
            ['global', 'current', 'global-config', 'enabled', false],
            ['campaign', chat.chatId, 'campaign-config', 'lorebookScopeId', 'persistent-scope'],
            ['campaign', chat.chatId, 'tracker', 'currentMemo', 'Before'],
            ['campaign', other.chatId, 'tracker', 'currentMemo', 'Other memo'],
        ]) multihog.commitComponent({ scope, scopeId, component, expectedRevision: 0,
            mutationId: `setup-${scopeId}-${component}`, operations: [{ type: 'set', path, value }] });
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1,
            mutationId: 'second-memo', operations: [{ type: 'set', path: 'currentMemo', value: 'After' }] });
        const before = multihog.bootstrap(chat.chatId);
        const expectedRevisions = Object.fromEntries(Object.entries(before.campaign).map(([key, doc]) => [key, doc.revision]));
        expectedRevisions['global-config'] = before.global.revision;
        const request = { chatId: chat.chatId, mutationId: 'reset-config', expectedRevisions };
        multihog.testHooks = { beforeCommit() { throw new Error('injected reset failure'); } };
        expect(() => multihog.resetConfiguration(request)).toThrow('injected reset failure');
        expect(multihog.bootstrap(chat.chatId)).toEqual(before);
        multihog.testHooks = {};
        const result = multihog.resetConfiguration(request);
        expect(multihog.resetConfiguration(request)).toEqual(result);
        const after = multihog.bootstrap(chat.chatId);
        expect(after.global.value).toEqual({});
        expect(after.campaign.tracker.value).toEqual({});
        expect(after.campaign['campaign-config'].value).toEqual({ lorebookScopeId: 'persistent-scope' });
        expect(after.history.memoHistory).toEqual([]);
        expect(multihog.bootstrap(other.chatId).campaign.tracker.value).toEqual({ currentMemo: 'Other memo' });
        expect(() => multihog.resetConfiguration({ ...request, mutationId: 'stale-reset' })).toThrow(MultihogRevisionConflictError);
        expect(multihog.bootstrap(chat.chatId)).toEqual(after);
    });

    test('clear tracker deletes durable undo data, preserves relationships, and rolls back on failure', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'tracker-initial', operations: [{ type: 'set', path: 'currentMemo', value: 'Before' },
                { type: 'set', path: 'npcRelationshipValues', value: { 'NPC:1': { friendship: 3 } } }] });
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1,
            mutationId: 'tracker-second', operations: [{ type: 'set', path: 'currentMemo', value: 'After' }] });
        const before = multihog.bootstrap(chat.chatId);
        const request = { chatId: chat.chatId, expectedRevision: 2, mutationId: 'clear-tracker' };
        multihog.testHooks = { beforeCommit() { throw new Error('clear failure'); } };
        expect(() => multihog.clearTracker(request)).toThrow('clear failure');
        expect(multihog.bootstrap(chat.chatId)).toEqual(before);
        multihog.testHooks = {};
        const result = multihog.clearTracker(request);
        expect(multihog.clearTracker(request)).toEqual(result);
        expect(result.value).toMatchObject({ currentMemo: '', quests: [], npcRelationshipValues: { 'NPC:1': { friendship: 3 } } });
        expect(multihog.bootstrap(chat.chatId).history.memoHistory).toEqual([]);
        expect(multihog.database.prepare('SELECT count(*) AS n FROM history_blobs').get().n).toBe(0);
        expect(() => multihog.clearTracker({ ...request, mutationId: 'stale-clear' })).toThrow(MultihogRevisionConflictError);
    });

    test('makes mutations idempotent and bounds append operations', () => {
        const request = {
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: 0, mutationId: 'append-log',
            operations: [{ type: 'collection.append', path: 'npcRelationshipLog.Sera', value: { delta: 1 }, maxItems: 2 }],
        };
        const first = multihog.commitComponent(request);
        expect(multihog.commitComponent(request)).toMatchObject({ revision: first.revision, idempotent: true });
        expect(() => multihog.commitComponent({
            ...request, operations: [{ type: 'set', path: 'currentMemo', value: 'reuse' }],
        })).toThrow(MultihogMutationReuseError);
    });

    test('bounds shared history across campaigns without pruning live memo data', () => {
        multihog.memoHistoryRetentionBytes = 1100;
        const other = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Quota', messages: [], mutationId: 'quota-chat' });
        const values = Array.from({ length: 14 }, () => crypto.randomBytes(700).toString('base64'));
        for (const id of [chat.chatId, other.chatId]) {
            values.forEach((value, index) => multihog.commitComponent({ scope: 'campaign', scopeId: id, component: 'tracker',
                expectedRevision: index, mutationId: `quota-${id}-${index}`, operations: [{ type: 'set', path: 'currentMemo', value }] }));
            expect(multihog.bootstrap(id).campaign.tracker.value.currentMemo).toBe(values.at(-1));
            expect(multihog.getStatus().memoHistoryBytes).toBeLessThanOrEqual(1100);
        }
        expect(multihog.bootstrap(other.chatId).history.memoHistory).toEqual([values.at(-2)]);
        expect(multihog.bootstrap(chat.chatId).history.memoHistory).toEqual([]);
    });

    test('retains at most ten prior steps, deduplicates blobs, and verifies their checksum', () => {
        for (let i = 0; i < 14; i++) multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId,
            component: 'tracker', expectedRevision: i, mutationId: `history-${i}`,
            operations: [{ type: 'set', path: 'currentMemo', value: String(i % 2) }] });
        expect(multihog.bootstrap(chat.chatId).history.memoHistory).toHaveLength(10);
        expect(multihog.database.prepare('SELECT count(*) AS n FROM history_blobs').get().n).toBe(3);
        const hash = multihog.database.prepare('SELECT memo_checksum FROM campaign_history LIMIT 1').get().memo_checksum;
        multihog.database.prepare('UPDATE history_blobs SET compressed_payload = ?, raw_bytes = ? WHERE checksum = ?')
            .run(zlib.gzipSync('"tampered"'), 10, hash);
        expect(() => multihog.bootstrap(chat.chatId)).toThrow(expect.objectContaining({ code: 'HISTORY_CORRUPT' }));
    });

    test('component commit retries preserve data after a lost post-commit acknowledgement', () => {
        const request = { scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'lost-component-ack', operations: [{ type: 'set', path: 'currentMemo', value: 'Committed' }] };
        multihog.testHooks = { afterCommit() { throw new Error('lost acknowledgement'); } };
        expect(() => multihog.commitComponent(request)).toThrow('lost acknowledgement');
        expect(multihog.bootstrap(chat.chatId).campaign.tracker).toMatchObject({ revision: 1, value: { currentMemo: 'Committed' } });
        multihog.testHooks = {};
        expect(multihog.commitComponent(request)).toMatchObject({ revision: 1, idempotent: true });
    });

    test('undo and redo restore memo and scoped maps together, preserve core edits, and survive restart', () => {
        const oldMap = { version: 3, site: 'Harbor', kind: 'SETTLEMENT',
            areas: [{ id: 'pier', name: 'Pier', knowledge: 'KNOWN', geometry: ['old occupancy'], connections: [] }], assets: [] };
        const newMap = { ...oldMap, areas: [{ id: 'pier', name: 'Pier', knowledge: 'KNOWN', geometry: ['new occupancy'], connections: [] }] };
        lorebooks.commitEntries({ scopeId: chat.chatId, mutationId: 'seed-harbor', operations: [{
            op: 'create', book: 'A freely named atlas', category: 'LOC', label: 'Harbor',
            fields: { Overview: 'Original description' }, content: '', map: { document: oldMap },
        }] });
        const id = lorebooks.catalog({ scopeId: chat.chatId })[0].id;
        const writeMemo = (value, expectedRevision, mutationId) => multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId,
            component: 'tracker', expectedRevision, mutationId, operations: [{ type: 'set', path: 'currentMemo', value }] });
        writeMemo('Before', 0, 'map-before');
        writeMemo('After', 1, 'map-after');
        lorebooks.commitEntries({ scopeId: chat.chatId, mutationId: 'hand-edit-harbor', operations: [
            { op: 'replace', id, content: 'Hand-edited description' },
            { op: 'setMap', id, document: newMap },
        ] });
        const view = multihog.listTrackerHistory(chat.chatId);
        expect(view.history.dungeonMapHistory[0].maps[0]).toMatchObject({ publicId: id });
        const request = { chatId: chat.chatId, expectedRevision: view.revision, token: view.token, mutationId: 'map-undo', action: 'undo' };
        multihog.testHooks = { beforeCommit() { throw new Error('history rollback'); } };
        expect(() => multihog.changeTrackerHistory(request)).toThrow('history rollback');
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.value.currentMemo).toBe('After');
        expect(JSON.stringify(lorebooks.getMap(id).document)).toContain('new occupancy');
        multihog.testHooks = {};
        const result = multihog.changeTrackerHistory(request);
        expect(result).toMatchObject({ revision: 3, affectedIds: [id], loreChanged: true });
        expect(lorebooks.readEntries([id])[0].entry.content).toContain('Hand-edited description');
        expect(JSON.stringify(lorebooks.getMap(id).document)).toContain('old occupancy');
        expect(multihog.changeTrackerHistory(request)).toEqual(result);
        expect(lorebooks.verifySearchIndex()).toBe(true);
        lorebooks.reconcileProjections();
        expect(lorebooks.getStatus().dirtyBooks).toBe(0);
        multihog.close();
        multihog = new MultihogRepository(directories.root);
        const redoView = multihog.listTrackerHistory(chat.chatId);
        expect(redoView.redoCount).toBe(1);
        multihog.changeTrackerHistory({ chatId: chat.chatId, expectedRevision: redoView.revision, token: redoView.token,
            mutationId: 'map-redo', action: 'redo' });
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.value.currentMemo).toBe('After');
        expect(JSON.stringify(lorebooks.getMap(id).document)).toContain('new occupancy');
        writeMemo('New timeline', 4, 'discard-redo');
        expect(multihog.listTrackerHistory(chat.chatId).redoCount).toBe(0);
    });

    test('memo and derived quest rows restore together across restart, retry and history rollback', () => {
        const write = (memo, quests, revision, mutationId) => multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId,
            component: 'tracker', expectedRevision: revision, mutationId, operations: [
                { type: 'set', path: 'currentMemo', value: memo }, { type: 'set', path: 'quests', value: quests },
            ] });
        const before = [{ id: 'delivery', status: 'active', custom: { exact: true } }];
        const after = [{ ...before[0], status: 'completed' }];
        write('Active memo', before, 0, 'quest-before'); write('Completed memo', after, 1, 'quest-after');
        const view = multihog.listTrackerHistory(chat.chatId);
        const request = { chatId: chat.chatId, expectedRevision: view.revision, token: view.token, mutationId: 'quest-undo', action: 'undo' };
        multihog.testHooks = { beforeCommit() { throw new Error('quest undo rollback'); } };
        expect(() => multihog.changeTrackerHistory(request)).toThrow('quest undo rollback');
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.value.quests).toEqual(after);
        multihog.testHooks = {}; multihog.changeTrackerHistory(request);
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.value).toMatchObject({ currentMemo: 'Active memo', quests: before });
        multihog.close(); multihog = new MultihogRepository(directories.root);
        expect(multihog.changeTrackerHistory(request)).toMatchObject({ revision: 3 });
        const redo = multihog.listTrackerHistory(chat.chatId);
        multihog.changeTrackerHistory({ chatId: chat.chatId, expectedRevision: redo.revision, token: redo.token, mutationId: 'quest-redo', action: 'redo' });
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.value).toMatchObject({ currentMemo: 'Completed memo', quests: after });
    });

    test('history inspection tokens reject intervening map edits without changing memo or consuming steps', () => {
        for (let revision = 0; revision < 2; revision++) multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId,
            component: 'tracker', expectedRevision: revision, mutationId: `token-memo-${revision}`,
            operations: [{ type: 'set', path: 'currentMemo', value: String(revision) }] });
        const view = multihog.listTrackerHistory(chat.chatId);
        lorebooks.commitEntries({ scopeId: chat.chatId, mutationId: 'add-cave-map', operations: [{
            op: 'create', book: 'Not named after a chat', category: 'LOC', label: 'Cave',
            fields: { Overview: 'Dark cave.' }, content: '',
            map: { document: { version: 3, site: 'Cave', kind: 'DUNGEON', areas: [{ id: 'mouth', name: 'Mouth', knowledge: 'KNOWN', connections: [] }], assets: [] } },
        }] });
        expect(() => multihog.changeTrackerHistory({ chatId: chat.chatId, expectedRevision: view.revision,
            token: view.token, mutationId: 'stale-history-token', action: 'undo' }))
            .toThrow(expect.objectContaining({ code: 'HISTORY_CONFLICT' }));
        expect(multihog.bootstrap(chat.chatId).campaign.tracker.value.currentMemo).toBe('1');
        expect(multihog.listTrackerHistory(chat.chatId).history.memoHistory).toEqual(['0']);
        expect(multihog.listTrackerHistory(chat.chatId).redoCount).toBe(0);
    });

    test('manages revisioned generation profiles without storing nested secrets', () => {
        const created = multihog.saveGenerationProfile({
            name: 'Narrator', provider: 'OpenRouter', config: { model: 'test/model', routing: { order: ['A'] } },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile-create',
        });
        expect(created).toMatchObject({ name: 'Narrator', provider: 'openrouter', revision: 1,
            secretRefs: { apiKey: 'api_key_openrouter' } });
        expect(multihog.listGenerationProfiles()).toEqual([created]);
        expect(multihog.bootstrap(chat.chatId).generationProfiles).toEqual([created]);

        const updated = multihog.saveGenerationProfile({
            id: created.id, name: 'Narrator 2', provider: 'openrouter', config: { model: 'next/model' },
            secretRefs: created.secretRefs, expectedRevision: 1, mutationId: 'profile-update',
        });
        expect(updated).toMatchObject({ id: created.id, name: 'Narrator 2', revision: 2 });
        expect(() => multihog.saveGenerationProfile({
            id: created.id, name: 'Stale', provider: 'openrouter', expectedRevision: 1, mutationId: 'profile-stale',
        })).toThrow(MultihogRevisionConflictError);
        expect(() => multihog.saveGenerationProfile({
            name: 'Leaky', provider: 'openrouter', config: { routing: { headers: { Authorization: 'Bearer value' } } },
            expectedRevision: 0, mutationId: 'profile-secret',
        })).toThrow(expect.objectContaining({ code: 'SECRET_VALUE_REJECTED',
            details: { fields: ['routing.headers.Authorization'] } }));
        expect(() => multihog.saveGenerationProfile({
            name: 'Raw secret', provider: 'openrouter', secretRefs: { apiKey: 'sk-actual-secret' },
            expectedRevision: 0, mutationId: 'profile-raw-secret',
        })).toThrow(expect.objectContaining({ code: 'INVALID_SECRET_REFERENCE' }));

        const removal = { id: created.id, expectedRevision: 2, mutationId: 'profile-delete' };
        expect(multihog.deleteGenerationProfile(removal)).toMatchObject({ id: created.id, deleted: true, revision: 2 });
        expect(multihog.deleteGenerationProfile(removal)).toMatchObject({ id: created.id, deleted: true, revision: 2 });
        expect(multihog.listGenerationProfiles()).toEqual([]);
    });

    test('keeps the shared campaign registry exhaustive and duplicate-free', () => {
        expect(assertCampaignRegistryExhaustive(CAMPAIGN_STATE_KEYS)).toBe(true);
        expect(new Set(CAMPAIGN_STATE_KEYS).size).toBe(CAMPAIGN_STATE_KEYS.length);
    });

    test.each([
        ['openaiKey', 'credential'],
        ['gameCartridges', [{ payload: { routerOpenaiKey: 'credential' } }]],
        ['customConnection', { endpoint: 'https://user:credential@example.invalid' }],
        ['customConnection', { endpoint: 'https://example.invalid?api_key=credential' }],
        ['customConnection', { headers: { 'X-API-Key': 'credential' } }],
    ])('rejects credential configuration at %s without changing revisions or recording success', (field, value) => {
        const before = multihog.bootstrap(chat.chatId);
        const events = multihog.listEvents();
        expect(() => multihog.commitComponent({ scope: 'global', scopeId: 'current', component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            mutationId: 'credential-reject', expectedRevision: 0, operations: [{ type: 'set', path: field, value }] }))
            .toThrow(expect.objectContaining({ code: 'SECRET_VALUE_REJECTED' }));
        expect(multihog.bootstrap(chat.chatId).global).toEqual(before.global);
        expect(multihog.database.prepare('SELECT count(*) AS n FROM multihog_mutation_receipts').get().n).toBe(0);
        expect(multihog.listEvents()).toEqual(events);
    });

    test('drops retired direct-provider fields from reads and the next valid configuration write', () => {
        const initial = multihog.commitComponent({ scope: 'global', scopeId: 'current', component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            mutationId: 'valid-config', expectedRevision: 0, operations: [{ type: 'set', path: 'portraitNpcSystemPrompt', value: 'Preserve exactly' }] });
        const obsolete = { ...initial.value, openaiKey: 'obsolete-key', ollamaModel: 'obsolete-model',
            gameCartridges: [{ payload: { routerOpenaiKey: 'obsolete-key', customModules: { 'Secret Bob': 'Keep me' } } }] };
        const payload = JSON.stringify(obsolete);
        multihog.database.prepare("UPDATE multihog_components SET payload = ?, checksum = ? WHERE scope_type = 'global'")
            .run(payload, crypto.createHash('sha256').update(payload).digest('hex'));
        const loaded = multihog.bootstrap(chat.chatId).global;
        expect(JSON.stringify(loaded)).not.toContain('obsolete-');
        expect(loaded.value.gameCartridges[0].payload.customModules).toEqual({ 'Secret Bob': 'Keep me' });
        const saved = multihog.commitComponent({ scope: 'global', scopeId: 'current', component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            mutationId: 'clean-config', expectedRevision: loaded.revision, operations: [{ type: 'set', path: 'debugMode', value: true }] });
        expect(saved.value.portraitNpcSystemPrompt).toBe('Preserve exactly');
        expect(multihog.database.prepare("SELECT payload FROM multihog_components WHERE scope_type = 'global'").get().payload)
            .not.toContain('obsolete-');
        expect(() => multihog.commitComponent({ scope: 'global', scopeId: 'current', component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            mutationId: 'retired-model', expectedRevision: saved.revision, operations: [{ type: 'set', path: 'ollamaUrl', value: 'http://localhost:11434' }] }))
            .toThrow(expect.objectContaining({ code: 'RETIRED_CONNECTION_FIELD' }));
    });

    test('secret references cannot smuggle values or arbitrary authorities into profiles', () => {
        for (const [index, reference] of [
            { key: 'api_key_openai', id: 'named', value: 'credential' },
            { key: 'not_an_authority', id: 'named' }, null,
        ].entries()) {
            expect(() => multihog.saveGenerationProfile({ name: 'Invalid', provider: 'openai', config: { model: 'test' },
                secretRefs: { apiKey: reference }, mutationId: 'invalid-ref-' + index, expectedRevision: 0 }))
                .toThrow(expect.objectContaining({ code: 'INVALID_SECRET_REFERENCE' }));
        }
        expect(multihog.listGenerationProfiles()).toEqual([]);
    });

    test('bounds profiles at 256 while allowing revisioned updates and deletion', () => {
        const insert = multihog.database.prepare(`INSERT INTO multihog_generation_profiles
            (id, name, provider, config_json, secret_refs_json, revision, created_at, updated_at) VALUES (?, ?, 'openai', '{}', '{}', 1, 1, 1)`);
        for (let i = 0; i < 256; i++) insert.run('profile-' + i, 'Profile ' + i);
        expect(() => multihog.saveGenerationProfile({ name: 'Extra', provider: 'openai', mutationId: 'extra', expectedRevision: 0 }))
            .toThrow(expect.objectContaining({ code: 'PROFILE_LIMIT_REACHED' }));
        expect(multihog.saveGenerationProfile({ id: 'profile-0', name: 'Updated', provider: 'openai', mutationId: 'update', expectedRevision: 1 }).revision).toBe(2);
        multihog.deleteGenerationProfile({ id: 'profile-1', mutationId: 'remove', expectedRevision: 1 });
        expect(multihog.saveGenerationProfile({ name: 'Extra', provider: 'openai', mutationId: 'extra', expectedRevision: 0 }).revision).toBe(1);
        expect(multihog.listGenerationProfiles()).toHaveLength(256);
    });

    test('commits a user turn and durable Narrator job in one chat transaction', () => {
        const profile = multihog.saveGenerationProfile({
            name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'create-profile',
        });
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-turn', userMessage: { name: 'Player', is_user: true, mes: 'Enter the mine.' },
            profileId: profile.id, inputRevisions: { tracker: 999, loreScope: 999 },
        });
        expect(queued).toMatchObject({ revision: 2, status: 'queued' });
        const stored = chats.getChat(chat.chatId);
        expect(stored.messages.at(-1).mes).toBe('Enter the mine.');
        const run = multihog.getGenerationRun(queued.runId);
        expect(run).toMatchObject({ chatId: chat.chatId, status: 'queued', profile: { provider: 'openrouter' } });
        expect(run.inputRevisions).toMatchObject({ chat: 2, profile: 1, tracker: 0, loreScope: 0 });
        expect(run.inputRevisions).not.toMatchObject({ tracker: 999, loreScope: 999 });
        expect(run.jobs).toEqual(expect.arrayContaining([
            expect.objectContaining({ kind: 'pre-prompt-context', required: true, status: 'queued' }),
            expect.objectContaining({ kind: 'prompt-snapshot', required: true, status: 'queued', dependencies: [queued.prePromptJobId] }),
            expect.objectContaining({ kind: 'narrator', required: true, status: 'queued', dependencies: [queued.promptSnapshotJobId] }),
        ]));
        expect(stored.drafts).toEqual([expect.objectContaining({ draftId: queued.draftId })]);
        expect(run.draft.payload).toMatchObject({ mes: '', extra: { streaming: true } });
    });

    test('freezes independently assigned agent profiles into the generation run', () => {
        const narrator = multihog.saveGenerationProfile({
            name: 'Narrator', provider: 'openrouter', config: { model: 'large/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'narrator-profile',
        });
        const tracker = multihog.saveGenerationProfile({
            name: 'Tracker', provider: 'openai', config: { model: 'small/model', temperature: 0.1 },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'tracker-profile',
        });
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-agent-profiles', userMessage: { name: 'Player', is_user: true, mes: 'Proceed.' },
            profileId: narrator.id, agentProfileIds: { 'state-tracker': tracker.id },
        });
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.profile).toMatchObject({ provider: 'openrouter', config: { model: 'large/model' },
            agentProfiles: { 'state-tracker': { provider: 'openai', config: { model: 'small/model', temperature: 0.1 } } } });
        multihog.saveGenerationProfile({
            id: tracker.id, name: 'Tracker changed', provider: 'openai', config: { model: 'different/model' },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 1, mutationId: 'tracker-profile-change',
        });
        expect(multihog.getGenerationRun(queued.runId).profile.agentProfiles['state-tracker'].config.model).toBe('small/model');
    });

    test('retries a queued turn without duplicating its generated IDs or hitting its own barrier', () => {
        const request = {
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'retry-queued-turn', userMessage: { name: 'Player', is_user: true, mes: 'Only once.' },
        };
        const first = chats.queueGeneration(request);
        const second = chats.queueGeneration(request);
        expect(second).toMatchObject({
            runId: first.runId, userMessageId: first.userMessageId, assistantMessageId: first.assistantMessageId,
            prePromptJobId: first.prePromptJobId, promptSnapshotJobId: first.promptSnapshotJobId,
            narratorJobId: first.narratorJobId, draftId: first.draftId, revision: first.revision,
        });
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        expect(multihog.database.prepare('SELECT count(*) AS count FROM multihog_generation_runs').get().count).toBe(1);
        expect(multihog.getGenerationRun(first.runId).jobs).toHaveLength(3);
        expect(() => chats.queueGeneration({ ...request, userMessage: { mes: 'Different request.' } }))
            .toThrow(expect.objectContaining({ code: 'MUTATION_ID_REUSE' }));
        expect(() => chats.queueGeneration({
            ...request, mutationId: 'next-turn', expectedRevision: first.revision, loadToken: first.loadToken,
        })).toThrow(expect.objectContaining({ code: 'TURN_BARRIER_PENDING' }));
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
    });

    test('server coordinator commits a checksummed prompt snapshot without claiming unsupported jobs', () => {
        multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: 0, mutationId: 'seed-tracker',
            operations: [{ type: 'set', path: 'currentMemo', value: '[TIME] Day 1, 8:00 AM [/TIME]' }],
        });
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-snapshot-turn', userMessage: { name: 'Player', is_user: true, mes: 'Open the gate.' },
            inputRevisions: { tracker: 999 },
        });
        const coordinator = new GenerationCoordinator(multihog);
        expect(coordinator.runOnce()).toBe(2);
        expect(coordinator.runOnce()).toBe(0);

        const run = multihog.getGenerationRun(queued.runId);
        expect(run.promptSnapshot).toMatchObject({
            version: 1,
            runId: queued.runId,
            inputRevisions: { tracker: 1 },
            chat: {
                id: chat.chatId,
                revision: 2,
                messages: [expect.objectContaining({ payload: expect.objectContaining({ mes: 'Open the gate.' }) })],
            },
            components: {
                tracker: expect.objectContaining({ revision: 1, value: { currentMemo: '[TIME] Day 1, 8:00 AM [/TIME]' } }),
            },
        });
        expect(run.promptSnapshot.checksum).toMatch(/^[a-f0-9]{64}$/);
        expect(run.promptSnapshot.accounting).toMatchObject({
            version: 1, tokenizer: 'cl100k_base', accuracy: 'reference-text-only',
            messageTextTokens: expect.any(Number),
        });
        expect(run.promptSnapshot.accounting.messageTextTokens).toBeGreaterThan(0);
        expect(run.promptSnapshot.accounting.contributions.map(row => row.kind))
            .toEqual(run.promptSnapshot.contributions.map(row => row.kind));
        expect(run.promptSnapshot.contributions.map(item => item.kind)).toEqual(
            expect.arrayContaining(['memo']),
        );
        expect(run.promptSnapshot.contributions.find(item => item.kind === 'memo').content)
            .toContain('[TIME] Day 1, 8:00 AM [/TIME]');
        expect(run.jobs.find(job => job.kind === 'prompt-snapshot')).toMatchObject({
            status: 'succeeded', output: { checksum: run.promptSnapshot.checksum },
        });
        expect(run.jobs.find(job => job.kind === 'narrator').status).toBe('queued');
        expect(multihog.claimNextJob({ kinds: ['not-implemented'] })).toBeNull();
    });

    test('pre-prompt validation fails closed when authoritative component revisions change', () => {
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-stale-context', userMessage: { name: 'Player', is_user: true, mes: 'Wait.' },
        });
        multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: 0, mutationId: 'late-tracker-change',
            operations: [{ type: 'set', path: 'currentMemo', value: 'Changed after queue.' }],
        });
        const job = multihog.claimNextJob({ kinds: ['pre-prompt-context'] });
        expect(() => multihog.completePrePromptContextJob({ jobId: job.id, leaseToken: job.leaseToken }))
            .toThrow(expect.objectContaining({ code: 'GENERATION_INPUT_REVISION_CONFLICT' }));
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    test('rejects queued chat edits and does not bypass snapshot validation with generic completion', () => {
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-edited-turn', userMessage: { name: 'Player', is_user: true, mes: 'Original.' },
        });
        const prePrompt = multihog.claimNextJob();
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken });
        const snapshotJob = multihog.claimNextJob({ kinds: ['prompt-snapshot'] });
        expect(() => multihog.completeJob({ jobId: snapshotJob.id, leaseToken: snapshotJob.leaseToken }))
            .toThrow(expect.objectContaining({ code: 'PROMPT_SNAPSHOT_REQUIRED' }));
        expect(() => chats.commitChat({
            chatId: chat.chatId, expectedRevision: queued.revision, loadToken: queued.loadToken,
            mutationId: 'edit-queued-turn', operations: [{ type: 'message.replace', messageId: queued.userMessageId,
                payload: { name: 'Player', is_user: true, mes: 'Edited after queueing.' } }],
        })).toThrow(expect.objectContaining({ code: 'GENERATION_IN_PROGRESS' }));
        multihog.completePromptSnapshotJob({ jobId: snapshotJob.id, leaseToken: snapshotJob.leaseToken });
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.promptSnapshot.checksum).toMatch(/^[a-f0-9]{64}$/);
        expect(run.jobs.find(job => job.kind === 'narrator').status).toBe('queued');
        expect(multihog.claimNextJob({ kinds: ['narrator'] })).toBeTruthy();
    });

    test('retries required jobs four times and then closes the turn barrier', () => {
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-failing-turn', userMessage: { name: 'Player', is_user: true, mes: 'Fail safely.' },
        });
        for (let attempt = 1; attempt <= 4; attempt++) {
            const job = multihog.claimNextJob();
            expect(job.attempts).toBe(attempt);
            const run = multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
                error: { code: 'INJECTED', attempt } });
            if (attempt < 4) {
                expect(run.jobs.find(item => item.id === job.id).status).toBe('waiting_retry');
                multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
            }
        }
        expect(multihog.getGenerationRun(queued.runId).status).toBe('barrier_failed');
        expect(multihog.retryGeneration(queued.runId).retried).toBe(1);
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(false);
    });

    test('queues the next turn after an uncommitted Narrator barrier fails', () => {
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-uncommitted-fail', userMessage: { name: 'Player', is_user: true, mes: 'Fail safely.' },
        });
        for (let attempt = 1; attempt <= 4; attempt++) {
            const job = multihog.claimNextJob();
            multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: 'INJECTED', attempt } });
            if (attempt < 4) {
                multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
            }
        }
        expect(multihog.getGenerationRun(queued.runId).status).toBe('barrier_failed');
        const next = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 2, loadToken: queued.loadToken,
            mutationId: 'next-turn-after-failed-draft', userMessage: { mes: 'Try again.' },
        });
        expect(next).toMatchObject({ status: 'queued', revision: 3 });
        expect(multihog.getGenerationRun(queued.runId).status).toBe('aborted');
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.required && job.status === 'failed')).toBeUndefined();
    });

    test('keeps the turn barrier after a committed reply with failed required post-turn', () => {
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-committed-fail', userMessage: { name: 'Player', is_user: true, mes: 'Proceed.' },
        });
        const prePrompt = multihog.claimNextJob();
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken, output: { promptReady: true } });
        expect(new GenerationCoordinator(multihog).runOnce()).toBe(1);
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        const finalized = chats.finalizeGeneration({
            runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-committed-fail', payload: { name: 'Narrator', is_user: false, mes: 'The gate opens.' },
        });
        for (let attempt = 1; attempt <= 4; attempt++) {
            const job = multihog.claimNextJob({ kinds: ['map-and-relationships'] });
            expect(job.kind).toBe('map-and-relationships');
            const run = multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, error: { code: 'INJECTED', attempt } });
            if (attempt < 4) {
                expect(run.jobs.find(item => item.id === job.id).status).toBe('waiting_retry');
                multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
            }
        }
        expect(multihog.getGenerationRun(queued.runId).status).toBe('barrier_failed');
        expect(multihog.getGenerationRun(queued.runId).selectedVariantId).toBeTruthy();
        expect(() => chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: finalized.revision, loadToken: finalized.loadToken,
            mutationId: 'blocked-after-commit', userMessage: { mes: 'Must not commit.' },
        })).toThrow(expect.objectContaining({ code: 'TURN_BARRIER_FAILED' }));
    });

    test('selecting an already selected historical variant does not queue a rebuild', () => {
        const user = chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'append-older-user',
            operations: [{ type: 'message.append', payload: { name: 'Player', is_user: true, mes: 'Earlier turn.' } }],
        });
        const narrator = chats.commitChat({
            chatId: chat.chatId, expectedRevision: user.revision, loadToken: user.loadToken,
            mutationId: 'append-latest-narrator',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', is_user: false, mes: 'Latest reply.' } }],
        });
        const older = chats.getChat(chat.chatId).messages[0];
        const variantId = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(older.message_id).variant_id;
        const result = chats.selectMessageVariant({
            chatId: chat.chatId, messageId: older.message_id, variantId,
            expectedRevision: narrator.revision, loadToken: narrator.loadToken, mutationId: 'select-old-variant',
        });
        expect(result.rebuild).toBeNull();
        expect(chats.getChat(chat.chatId).messages.map(message => message.mes)).toEqual(['Earlier turn.', 'Latest reply.']);
        expect(Number(multihog.database.prepare(`SELECT count(*) AS count FROM multihog_generation_jobs
            WHERE kind = 'derived-state-rebuild'`).get().count)).toBe(0);
    });

    test('promotes a Narrator draft and creates the complete required post-turn pipeline atomically', () => {
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-complete-turn', userMessage: { name: 'Player', is_user: true, mes: 'Proceed.' },
        });
        const prePrompt = multihog.claimNextJob();
        expect(prePrompt.kind).toBe('pre-prompt-context');
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken, output: { promptReady: true } });
        expect(new GenerationCoordinator(multihog).runOnce()).toBe(1);
        const narrator = multihog.claimNextJob();
        expect(narrator.kind).toBe('narrator');
        const finalized = chats.finalizeGeneration({
            runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-complete-turn', payload: { name: 'Narrator', is_user: false, mes: 'The gate opens.' },
        });
        expect(finalized).toMatchObject({ status: 'streaming', revision: 3 });
        expect(multihog.getGenerationRun(queued.runId).jobs.map(job => job.kind)).toEqual(expect.arrayContaining([
            'map-and-relationships', 'keyword-activation', 'state-tracker', 'combat-rng',
            'map-updater', 'world-progression', 'map-evolution', 'lorebook-agent', 'lorebook-cleanup', 'world-progression-recheck',
        ]));
        expect(multihog.getGenerationRun(queued.runId).jobs.filter(job => [
            'map-and-relationships', 'keyword-activation', 'combat-rng',
        ].includes(job.kind)).every(job => job.required)).toBe(true);
        expect(multihog.getGenerationRun(queued.runId).jobs.filter(job => [
            'state-tracker', 'map-updater', 'world-progression', 'map-evolution',
            'lorebook-agent', 'lorebook-cleanup', 'world-progression-recheck',
        ].includes(job.kind)).every(job => job.required)).toBe(true);
        let claimed;
        while ((claimed = multihog.claimNextJob())) {
            multihog.completeJob({ jobId: claimed.id, leaseToken: claimed.leaseToken, output: { ok: true } });
        }
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('The gate opens.');
    });

    function claimRelationshipTurn(mode = 'regex', bars = true) {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config',
            expectedRevision: 0, mutationId: 'relationship-policy', operations: [
                { type: 'set', path: 'npcRelationshipBars', value: bars },
            ] });
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: 0, mutationId: 'relationship-global-policy', operations: [
                { type: 'set', path: 'npcRelationshipUpdateMode', value: mode },
                { type: 'set', path: 'npcRelationshipMaxDefault', value: 10 },
            ] });
        const book = lorebooks.replaceBook('NPCs', { entries: { 0: { uid: 0, key: ['Mira'], comment: 'Mira',
            content: 'Ferry keeper.', extensions: { rpgCategory: 'NPC' } } } }, { scopeId: chat.chatId });
        const id = book.data.entries[0].extensions.multihogStableId;
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: 0, mutationId: 'relationship-scale',
            operations: [{ type: 'set', path: 'npcRelationshipMax', value: 10 }] });
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-relationship-turn', userMessage: { mes: 'Call to Mira.', is_user: true } });
        const pre = multihog.claimNextJob();
        multihog.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-relationship-turn', payload: { name: 'Narrator', is_user: false,
                mes: '<div hidden>Dungeon Site: Ford\nArea: Landing\nA ferry.</div>\n'
                    + '*(Location: Ford, Landing)*\n*(Friendship: Mira +30 — helped her)*\n'
                    + '*(Affection: Missing +5)*' } });
        return { queued, id, job: multihog.claimNextJob({ kinds: ['map-and-relationships'] }) };
    }

    test('map capture, bounded relationship effects and acknowledgement commit together', () => {
        const { queued, id, job } = claimRelationshipTurn();
        const completion = executePostTurnJob({ repository: multihog, chats, lore: lorebooks, job });
        expect(completion.componentWrites.map(write => write.component)).toEqual(['map', 'tracker']);
        expect(multihog.getComponent('campaign', chat.chatId, 'map').revision).toBe(0);
        const result = multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion });
        expect(result.jobs.find(item => item.id === job.id)).toMatchObject({ status: 'succeeded', output: {
            relationshipApplied: 1, unresolvedRelationships: [{ npc: 'Missing', reason: 'unresolved' }],
            componentRevisions: { map: 1, tracker: 2 },
        } });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.npcRelationshipValues[id].friendship).toBe(10);
        expect(multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion }).id).toBe(queued.runId);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').revision).toBe(2);
    });

    test('failed completion leaves maps, relationships, variant effects and job unchanged', () => {
        const { job } = claimRelationshipTurn();
        const before = multihog.bootstrap(chat.chatId);
        const completion = executePostTurnJob({ repository: multihog, chats, lore: lorebooks, job });
        multihog.testHooks.beforeCommit = () => { throw new Error('injected post-turn failure'); };
        expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion }))
            .toThrow('injected post-turn failure');
        delete multihog.testHooks.beforeCommit;
        expect(multihog.bootstrap(chat.chatId).campaign).toEqual(before.campaign);
        expect(multihog.getGenerationRun(job.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    test.each([['state_tracker', true], ['regex', false]])('Narrator does not award relationships under %s policy with bars %s', (mode, bars) => {
        const { job } = claimRelationshipTurn(mode, bars);
        const completion = executePostTurnJob({ repository: multihog, chats, lore: lorebooks, job });
        expect(completion.output.relationshipApplied).toBe(0);
        expect(completion.componentWrites.map(write => write.component)).toEqual(['map']);
    });

    function claimKeywordTurn() {
        const { queued, id, job } = claimRelationshipTurn('state_tracker', false);
        const completion = executePostTurnJob({ repository: multihog, chats, lore: lorebooks, job });
        multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion });
        return { queued, id, job: multihog.claimNextJob({ kinds: ['keyword-activation'] }) };
    }

    test('keyword activation is read-only until the atomic job completion and retries exactly once', () => {
        const { id, job } = claimKeywordTurn();
        const before = lorebooks.getScopeState(chat.chatId);
        const completion = executePostTurnJob({ repository: multihog, chats, lore: lorebooks, job });
        expect(lorebooks.getScopeState(chat.chatId)).toEqual(before);
        const result = multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion });
        expect(result.jobs.find(item => item.id === job.id)).toMatchObject({ status: 'succeeded',
            output: { matched: [id], scopeRevision: before.revision + 1 } });
        expect(lorebooks.getScopeState(chat.chatId).value.keywordActivatedKeys).toEqual([id]);
        multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion });
        expect(lorebooks.getScopeState(chat.chatId).revision).toBe(before.revision + 1);
    });

    test('keyword activation and its acknowledgement roll back together', () => {
        const { job } = claimKeywordTurn();
        const before = lorebooks.getScopeState(chat.chatId);
        const completion = executePostTurnJob({ repository: multihog, chats, lore: lorebooks, job });
        const events = multihog.listEvents();
        multihog.testHooks.beforeCommit = () => { throw new Error('injected keyword failure'); };
        expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion })).toThrow('injected keyword failure');
        delete multihog.testHooks.beforeCommit;
        expect(lorebooks.getScopeState(chat.chatId)).toEqual(before);
        expect(multihog.listEvents()).toEqual(events);
        expect(multihog.getGenerationRun(job.runId).jobs.find(item => item.id === job.id).status).toBe('running');
    });

    test('a delayed keyword result cannot overwrite a hand edit or another scope field', () => {
        const { job } = claimKeywordTurn();
        const before = lorebooks.getScopeState(chat.chatId);
        const completion = executePostTurnJob({ repository: multihog, chats, lore: lorebooks, job });
        expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion,
            scopeWrite: { ...completion.scopeWrite, state: { ...completion.scopeWrite.state, activeRouterKeys: ['NPC:999'] } } }))
            .toThrow(expect.objectContaining({ code: 'INVALID_JOB_SCOPE_WRITE' }));
        lorebooks.saveScopeState({ scopeId: chat.chatId, expectedRevision: before.revision,
            mutationId: 'hand-pinned', state: { ...before.value, pinnedRouterKeys: ['NPC:999'] } });
        expect(() => multihog.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(lorebooks.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual(['NPC:999']);
    });

    test('executes keyword activation first but holds combat and maps behind State Tracker', () => {
        const book = lorebooks.replaceBook('NPCs', {
            entries: { 0: { uid: 0, key: ['Mira'], comment: 'Mira', content: 'Ferry keeper.', extensions: { rpgCategory: 'NPC' } } },
        }, { scopeId: chat.chatId });
        const miraId = book.data.entries[0].extensions.multihogStableId;
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: 1, loadToken: chat.loadToken,
            mutationId: 'queue-post-turn', userMessage: { name: 'Player', is_user: true, mes: 'Call to Mira.' },
        });
        const prePrompt = multihog.claimNextJob();
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken, output: { promptReady: true } });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({
            runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-post-turn', payload: { name: 'Narrator', is_user: false, mes: 'Mira waves from the ford.' },
        });
        const worker = new GenerationCoordinator(multihog, { chats, lore: lorebooks });
        expect(worker.runOnce()).toBe(2);
        const jobs = multihog.getGenerationRun(queued.runId).jobs;
        const tracker = jobs.find(job => job.kind === 'state-tracker');
        expect(jobs.find(job => job.kind === 'combat-rng').dependencies).toEqual([tracker.id]);
        expect(multihog.claimNextJob({ kinds: ['combat-rng', 'map-updater', 'world-progression', 'map-evolution', 'lorebook-agent'] })).toBeNull();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('streaming');
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(false);
        expect(lorebooks.getScopeState(chat.chatId).value.keywordActivatedKeys).toEqual([miraId]);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'lorebook-agent'))
            .toMatchObject({ required: true, status: 'queued' });
    });
});
