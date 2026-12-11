import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeAppStateRoot, closeAppStateRepository } = await import('../src/app-state/registry.js');
const { initializeChatStateRoot, closeChatStateRepository } = await import('../src/chat-state/registry.js');
const { initializeMultihogRoot, closeMultihogRepository } = await import('../src/multihog/registry.js');
const { closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/generation.js');
const { router: multihogRouter } = await import('../src/endpoints/multihog.js');
const { createLifecycleFeed } = await import('../public/scripts/multihog/lifecycle-client.js');

/** Real HTTP routes, SQLite repositories, worker, and SSE; no production user data. */
describe('generation HTTP restart and reconnect acceptance', () => {
    let directories, server, url, chats, lore, multihog, chat;
    const captures = [];
    const partial = 'A durable streamed batch. '.repeat(100);
    const controllers = [];
    let started, announce, release, initialText;
    let holdTracker = null;

    function open() {
        initializeAppStateRoot(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = initializeChatStateRoot(directories);
        multihog = initializeMultihogRoot(directories.root, { directories, chats, lore,
            readSecret: () => 'fixture-secret',
            provider: { async *dispatch(request) {
                captures.push({ purpose: request.purpose, profile: request.profile, messages: request.messages });
                if (request.purpose === 'Game Systems Wizard') {
                    yield { type: 'delta', text: '<fuel>You narrate fuel use.</fuel>' };
                    yield { type: 'done' };
                    return;
                }
                if (request.purpose === 'lorebook-agent') {
                    yield { type: 'tool_call', name: 'commit', arguments: '{}' };
                    yield { type: 'done' };
                    return;
                }
                if (request.purpose !== 'narrator') {
                    if (request.purpose === 'state-tracker' && holdTracker) {
                        await holdTracker(request);
                    }
                    if (request.purpose === 'world-progression') {
                        yield { type: 'delta', text: '## Wider Currents\nRegional trade slows.' };
                        yield { type: 'done', finishReason: 'stop' };
                        return;
                    }
                    yield { type: 'delta', text: ['map-evolution', 'map-updater'].includes(request.purpose) ? '{"noop":true}' : 'NO_CHANGES_DETECTED' };
                    yield { type: 'done' };
                    return;
                }
                yield { type: 'delta', text: initialText };
                announce(request);
                await new Promise(resolve => {
                    release = resolve;
                    request.signal.addEventListener('abort', resolve, { once: true });
                });
                yield { type: 'delta', text: 'Completed.' };
                yield { type: 'done' };
            } },
        });
    }

    function close() {
        closeMultihogRepository(directories.root);
        closeChatStateRepository(directories.root);
        closeLorebookRepository(directories.root);
        lore?.close(); lore = null;
        closeAppStateRepository(directories.root);
    }

    async function post(route, body = {}) {
        const response = await fetch(`${url}${route}`, { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    }

    beforeEach(async () => {
        captures.length = 0;
        initialText = partial;
        holdTracker = null;
        started = new Promise(resolve => { announce = resolve; });
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-http-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'HTTP fixture', mutationId: 'create' });
        multihog.saveGenerationProfile({ id: 'http-profile', name: 'HTTP profile', provider: 'openai',
            config: { model: 'frozen-model' }, secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        const app = express();
        app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/generation', router);
        app.use('/api/multihog', multihogRouter);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        url = `http://127.0.0.1:${server.address().port}/api/generation`;
    });

    afterEach(async () => {
        for (const controller of controllers.splice(0)) controller.abort();
        close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function queue() {
        return post('/start', { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'http-turn', profileId: 'http-profile', userMessage: { is_user: true, mes: 'Proceed.' } });
    }

    test('NPC relationship HTTP binds loaded identity and commits one named field with its audit log', async () => {
        const id = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'http-rel-seed', operations: [{ op: 'create', book: 'Relations', category: 'NPC',
            entry: { uid: 0, comment: 'Sera', content: 'Private NPC body', key: ['Captain'] } }] }).created[0].id;
        const postRelationship = async (action, body) => {
            const response = await fetch(`${url.replace('/api/generation', '/api/multihog')}/npc/relationship/${action}`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        const contract = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, entryId: id };
        expect((await postRelationship('read', { ...contract, loadToken: '' })).status).toBeGreaterThanOrEqual(400);
        const read = await postRelationship('read', contract); expect(read.status).toBe(200);
        expect(JSON.stringify(read.body)).not.toMatch(/Private NPC body|Captain/);
        const body = { inspection: read.body.inspection, operation: { type: 'set', field: 'friendship', value: 30 }, loadToken: chat.loadToken, mutationId: 'http-rel' };
        const result = await postRelationship('commit', body);
        expect(result).toMatchObject({ status: 200, body: { entryId: id, affectedIds: [id], component: 'tracker', value: { npcRelationshipValues: { [id]: { friendship: 30 } } } } });
        expect(await postRelationship('commit', body)).toEqual(result);
        expect((await postRelationship('commit', { ...body, mutationId: 'stale-rel' })).status).toBe(409);
        expect(captures).toHaveLength(0);
    });

    test('lore definition HTTP requires revisions, acknowledges the exact intent and rejects stale retries', async () => {
        const postDefinition = async body => {
            const response = await fetch(`${url.replace('/api/generation', '/api/multihog')}/lore/definitions/commit`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        expect((await postDefinition({})).status).toBe(428);
        const body = { expectedRevision: 0, mutationId: 'http-category', operation: { type: 'custom-create' } };
        const saved = await postDefinition(body);
        expect(saved).toMatchObject({ status: 200, body: { scopeId: 'current', component: 'global-config', revision: 1,
            mutationId: body.mutationId, operation: body.operation, affectedIds: ['custom:NEW_TAG'] } });
        expect(await postDefinition(body)).toEqual(saved);
        expect((await postDefinition({ ...body, mutationId: 'stale' })).status).toBe(409);
        expect((await postDefinition({ ...body, expectedRevision: 1, mutationId: 'invalid', operation: { type: 'custom-delete', id: 0 } })).status).toBe(400);
        expect(captures).toHaveLength(0); expect(chats.getChat(chat.chatId).messages).toEqual([]);
    });

    test('NPC editor HTTP writes preserve entry metadata and publish projections without provider dispatch', async () => {
        const seeded = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'http-npc-seed', operations: [
            { op: 'create', book: 'HTTP NPCs', category: 'NPC', fields: { Overview: 'Original.' }, entry: { uid: 0, comment: 'Sera', key: ['Sera'],
                content: '', extensions: { rpgCategory: 'NPC', unknown: 'keep' } } },
        ] });
        const contract = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, entryId: seeded.created[0].id };
        const read = await post('/npc/entry/read', contract);
        expect(read.status).toBe(200);
        expect(read.body.entry.renderedCore).toBe('Original.');
        const input = { ...contract, expectedEntryRevision: read.body.entry.revision, expectedBookRevision: read.body.entry.bookRevision,
            expectedScopeRevision: read.body.scopeRevision, content: 'Patient chronicle.', fields: { Overview: 'Patient.' }, mutationId: 'http-npc-edit' };
        const saved = await post('/npc/entry/commit', input);
        expect(saved.status).toBe(200);
        expect(saved.body.entry.content).toBe('Patient chronicle.');
        expect(saved.body.entry.renderedCore).toBe('Patient.');
        expect(saved.body.projection.dirtyBooks).toBe(0);
        expect(lore.readEntries([contract.entryId])[0].entry.extensions.unknown).toBe('keep');
        expect((await post('/npc/entry/commit', input)).body.entry).toEqual(saved.body.entry);
        expect((await post('/npc/entry/commit', { ...input, mutationId: 'http-stale-npc' })).status).toBe(409);
        expect((await post('/npc/entry/read', { ...contract, loadToken: undefined })).status).toBeGreaterThanOrEqual(400);
        expect(captures).toHaveLength(0);
    });

    test('World History HTTP purge requires inspected revisions and explicit confirmation', async () => {
        const postWorld = async (action, body) => {
            const response = await fetch(`${url.replace('/api/generation', '/api/multihog/world/history')}/${action}`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        lore.replaceBook('Renamed reports', { entries: { 0: { uid: 0, comment: 'Day 2', content: 'Report',
            extensions: { rpgCategory: 'WORLD', rpgWorldProgression: { periodLabel: 'Day 2' } } } } }, { scopeId: chat.chatId });
        const read = await postWorld('inspect', { chatId: chat.chatId });
        expect(read).toMatchObject({ status: 200, body: { worldCleared: 1, skeletonCleared: 0 } });
        expect(read.body.expectedRevisions).toEqual({ 'campaign-config': 0, scheduler: 0, map: 0 });
        const body = { chatId: chat.chatId, inspection: read.body, mutationId: 'world-purge-http' };
        expect((await postWorld('purge', body)).status).toBe(428);
        const committed = await postWorld('purge', { ...body, confirmation: 'PURGE_WORLD_HISTORY' });
        expect(committed).toMatchObject({ status: 200, body: { ok: true, worldCleared: 1, projection: { healthy: true } } });
        expect(await postWorld('purge', { ...body, confirmation: 'PURGE_WORLD_HISTORY' })).toEqual(committed);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_generation_jobs').get().n).toBe(0);
    });

    test('visual subject HTTP resolution returns a stable scoped UUID without bodies or provider calls', async () => {
        const seeded = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'http-subject-seed', operations: [{ op: 'create', book: 'Visual NPCs',
            category: 'NPC', label: 'Sera', fields: { Overview: 'PRIVATE_VISUAL_SOURCE' }, content: '', keys: ['Sera'] }] });
        const input = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: { kind: 'npc', entryId: seeded.created[0].id }, mutationId: 'http-visual-subject' };
        expect((await post('/visual/subject', { ...input, loadToken: null })).status).toBe(428);
        const result = await post('/visual/subject', input);
        expect(result).toMatchObject({ status: 200, body: { chatId: chat.chatId, subject: { kind: 'lore', label: 'Sera', entryId: seeded.created[0].id } } });
        expect(result.body.subject.id).toMatch(/^[0-9a-f-]{36}$/);
        expect(JSON.stringify(result.body)).not.toContain('PRIVATE_VISUAL_SOURCE');
        expect(await post('/visual/subject', input)).toEqual(result);
        expect(captures).toEqual([]);
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
    });

    test('Wizard HTTP rejects raw/stale requests and acknowledges a validated preview without config writes', async () => {
        const input = { callerId: 'game-system-preview', purpose: 'Game Systems Wizard', scope: 'campaign', chatId: chat.chatId,
            expectedChatRevision: chat.revision, profileId: 'http-profile', expectedProfileRevision: 1, expectedGlobalRevision: 0,
            expectedCampaignRevision: 0, expectedTrackerRevision: 0, mutationId: 'http-wizard',
            intent: { kind: 'game-system', mode: 'section-create', description: 'Add fuel.' } };
        const send = async body => {
            const response = await fetch(url.replace('/api/generation', '/api/multihog/utility/start'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        expect((await send({ ...input, callerId: 'game-systems-wizard', intent: undefined, messages: [] })).status).toBe(400);
        expect((await send({ ...input, expectedGlobalRevision: 99 })).status).toBe(409);
        expect((await send({ ...input, expectedTrackerRevision: undefined })).status).toBe(400);
        const result = await send(input);
        expect(result.status).toBe(202);
        for (let attempt = 0; attempt < 100 && multihog.getUtilityRun(result.body.runId).status !== 'succeeded'; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(multihog.getUtilityRun(result.body.runId)).toMatchObject({ status: 'succeeded', output: { gameSystem: { section: '<fuel>You narrate fuel use.</fuel>' } } });
        expect(multihog.getComponent('global', 'current', 'global-config').revision).toBe(0);
        expect(multihog.getComponent('campaign', chat.chatId, 'campaign-config').revision).toBe(0);
    });

    test('Wizard approval HTTP requires reviewed revisions and commits once without provider dispatch', async () => {
        const draft = { name: 'Fuel', icon: '✨', includeGm: true, gmTag: 'fuel', gmContent: 'Narrate fuel use.',
            includeTracker: true, trackerTag: 'FUEL', trackerLabel: 'Fuel', trackerIcon: '✨',
            trackerContent: 'Track fuel.\n[FUEL]\nFuel: 10/100\n[/FUEL]', driverTime: true,
            driverGmAnnotation: false, driverStatedFact: false, effectOwner: 'tracker', saveMode: 'apply', description: '' };
        const input = { chatId: chat.chatId, expectedChatRevision: chat.revision, expectedGlobalRevision: 0,
            expectedCampaignRevision: 0, draft, mutationId: 'http-wizard-approve' };
        const send = async body => {
            const response = await fetch(url.replace('/api/generation', '/api/multihog/game-systems/approve'), {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };
        expect((await send({ ...input, expectedGlobalRevision: undefined })).status).toBe(428);
        expect((await send({ ...input, expectedCampaignRevision: 99 })).status).toBe(409);
        expect((await send({ ...input, draft: { ...draft, trackerContent: '[OTHER]wrong[/OTHER]' } })).status).toBe(400);
        const approved = await send(input);
        expect(approved.status).toBe(200);
        expect(approved.body.systemId).toMatch(/^[0-9a-f-]{36}$/);
        expect((await send(input)).body).toEqual(approved.body);
        expect(multihog.getComponent('global', 'current', 'global-config').value.gameSystemDatabase).toHaveLength(1);
        const manage = async body => {
            const response = await fetch(url.replace('/api/generation', '/api/multihog/game-systems/commit'), {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };
        const management = { chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedGlobalRevision: approved.body.revisions['global-config'], expectedCampaignRevision: approved.body.revisions['campaign-config'],
            mutationId: 'http-disable', operation: { type: 'enabled', systemId: approved.body.systemId, enabled: false } };
        expect((await manage({ ...management, expectedGlobalRevision: undefined })).status).toBe(428);
        expect((await manage({ ...management, operation: { ...management.operation, enabled: 'false' } })).status).toBe(400);
        const disabled = await manage(management);
        expect(disabled.status).toBe(200);
        expect((await manage(management)).body).toEqual(disabled.body);
        expect(captures).toEqual([]);
        expect(chats.getChat(chat.chatId).revision).toBe(chat.revision);
    });

    test('portrait utility HTTP requires typed revisions and freezes server-owned subject prose', async () => {
        const seeded = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'http-portrait-seed', operations: [{ op: 'create', book: 'Portrait NPCs',
            category: 'NPC', label: 'Sera', content: 'Authoritative silver-haired captain.', keys: ['Sera'] }] });
        const inspected = await post('/visual/subject', { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: { kind: 'npc', entryId: seeded.created[0].id }, mutationId: 'http-portrait-subject' });
        const input = { callerId: 'portrait-subject', purpose: 'Visual Prompt', scope: 'campaign', chatId: chat.chatId, expectedChatRevision: chat.revision,
            profileId: 'http-profile', expectedProfileRevision: 1, expectedGlobalRevision: 0, expectedCampaignRevision: 0, expectedTrackerRevision: 0,
            expectedVisualRevision: 0, mutationId: 'http-portrait-prompt',
            intent: { kind: 'visual-prompt', mode: 'npc', subjectId: inspected.body.subject.id, subjectChecksum: inspected.body.subject.checksum } };
        const send = async body => {
            const response = await fetch(url.replace('/api/generation', '/api/multihog/utility/start'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        expect((await send({ ...input, expectedVisualRevision: undefined })).status).toBe(400);
        expect((await send({ ...input, intent: { ...input.intent, content: 'Forged browser body' } })).status).toBe(400);
        const result = await send(input);
        expect(result.status).toBe(202);
        const run = multihog.getUtilityRun(result.body.runId);
        expect(run.messages[1].content).toContain('Authoritative silver-haired captain.');
        expect(run.messages[1].content).not.toContain('Forged browser body');
        expect(run.policy.resultContract).toBe('visual-prompt-v1');
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
    });

    test('NPC creation HTTP requires a load token, acknowledges one atomic entry and repairs its projection', async () => {
        const contract = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, bookName: 'HTTP NPCs' };
        expect((await post('/npc/create/read', { ...contract, loadToken: null })).status).toBe(428);
        const read = await post('/npc/create/read', contract);
        expect(read.status).toBe(200);
        const input = { chatId: chat.chatId, expectedChatRevision: chat.revision, loadToken: chat.loadToken, destination: read.body,
            draft: { name: 'Sera', content: '[CORE]Captain[/CORE]', keywords: ['Sera'] }, mutationId: 'http-npc-create' };
        expect((await post('/npc/create/commit', { ...input, loadToken: null })).status).toBe(428);
        const result = await post('/npc/create/commit', input);
        expect(result).toMatchObject({ status: 200, body: { ok: true, projection: { healthy: true, dirtyBooks: 0 } } });
        expect((await post('/npc/create/commit', input)).body.entryId).toBe(result.body.entryId);
        expect((await post('/npc/create/commit', { ...input, mutationId: 'http-stale-creation' })).status).toBe(409);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.npcRelationshipValues[result.body.entryId]).toEqual({ friendship: 0, affection: 0 });
        expect(captures).toEqual([]);
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: chat.revision, messages: [] });
    });

    test('NPC creation HTTP resolves a unique scoped book when bookName is null and another campaign owns "NPCs"', async () => {
        lore.commitEntries({ scopeId: 'other-campaign', mutationId: 'http-foreign-npcs', operations: [
            { op: 'create', book: 'NPCs', label: 'Foreign NPC', category: 'NPC' },
        ] });
        const read = await post('/npc/create/read', {
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, bookName: null,
        });
        expect(read.status).toBe(200);
        expect(read.body.book).toEqual({ id: null, name: 'NPCs (2)', revision: 0 });
        const commit = await post('/npc/create/commit', {
            chatId: chat.chatId, expectedChatRevision: chat.revision, loadToken: chat.loadToken,
            destination: read.body,
            draft: { name: 'Kael', content: '[CORE]Scout[/CORE]', keywords: ['Kael'] },
            mutationId: 'http-npc-create-unique',
        });
        expect(commit).toMatchObject({ status: 200, body: { ok: true } });
        expect(lore.listScopeBooks(chat.chatId)).toEqual(['NPCs (2)']);
    });

    test('NPC literal library HTTP reads return committed identity, not browser bodies or campaign chronology', async () => {
        const library = multihog.commitNpcLibrary({ expectedRevision: 0, mutationId: 'http-npc-library', operations: [
            { op: 'create', name: 'Sera', content: '[CORE]Committed captain[/CORE]\nOld campaign history', keys: ['Sera'] },
        ] });
        const contract = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            bookName: 'Literal NPCs', expectedGlobalRevision: 1, source: { type: 'library', id: library.records[0].id } };
        const result = await post('/npc/create/source', contract);
        expect(result).toEqual({ status: 200, body: { name: 'Sera', content: '[CORE]Committed captain[/CORE]', keywords: ['Sera'] } });
        expect((await post('/npc/create/source', { ...contract, expectedGlobalRevision: 0 })).status).toBe(409);
        expect((await post('/npc/create/source', { ...contract, source: { ...contract.source, content: 'Forged body' } })).status).toBe(400);
        expect((await post('/npc/create/source', { ...contract, loadToken: null })).status).toBe(428);
        expect(lore.listScopeBooks(chat.chatId)).toEqual([]);
        expect(captures).toEqual([]);
    });

    test('manual Lorebook HTTP runs require revisions and expose durable status without private prompts', async () => {
        const request = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            profileId: 'http-profile', expectedProfileRevision: 1, mutationId: 'manual-lore-http',
            options: { mode: 'direct', instruction: 'Inspect the complete catalog.', lookback: 0 } };
        expect((await post('/lorebook/start', { ...request, loadToken: null })).status).toBe(428);
        expect((await post('/lorebook/start', { ...request, expectedProfileRevision: 99 })).status).toBe(409);
        expect((await post('/lorebook/start', { ...request, options: { transcript: 'Forged' } })).status).toBe(400);
        const queued = await post('/lorebook/start', request);
        expect(queued.status).toBe(202);
        expect((await post('/lorebook/start', request)).body).toEqual(queued.body);
        for (let i = 0; i < 100 && multihog.getGenerationRun(queued.body.runId).status !== 'finalized'; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        const result = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(result).toMatchObject({ mode: 'manual', agentKind: 'lorebook-agent', status: 'finalized',
            assistantMessageId: null, draft: null });
        expect(JSON.stringify(result)).not.toMatch(/fixture-secret|Inspect the complete catalog/);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(captures.map(capture => capture.purpose)).toEqual(['lorebook-agent']);
    });

    test('manual Architect HTTP rejects stale or absent identity and forged browser payloads before dispatch', async () => {
        const request = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            profileId: 'http-profile', expectedProfileRevision: 1, mutationId: 'manual-architect-http', options: {
                site: 'Cistern', entrance: 'Gate', kind: 'DUNGEON', scale: 'SMALL', threat: 'HIGH',
                prompt: 'Private map instruction.', brief_description: 'An old cistern.' } };
        expect((await post('/architect/start', { ...request, loadToken: null })).status).toBe(428);
        expect((await post('/architect/start', { ...request, expectedProfileRevision: 99 })).status).toBe(409);
        expect((await post('/architect/start', { ...request, options: { ...request.options, messages: [] } })).status).toBe(400);
        expect(captures).toEqual([]);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
    });

    test('Architect reference catalog is revisioned and idempotent without changing chat or starting a provider', async () => {
        const request = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, mutationId: 'catalog-http' };
        expect((await post('/architect/references', { ...request, loadToken: null })).status).toBe(428);
        const response = await post('/architect/references', request);
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ chatId: chat.chatId, scopeId: chat.chatId, books: [], characters: [], issues: [] });
        expect((await post('/architect/references', request)).body).toEqual(response.body);
        expect(captures).toEqual([]);
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: chat.revision, messages: [] });
    });

    test('manual World HTTP runs expose only acknowledged status, not private instructions or profile secrets', async () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'world-time', operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]' }] });
        const request = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            profileId: 'http-profile', expectedProfileRevision: 1, mutationId: 'manual-world-http', options: { instruction: 'Private tariff instruction' } };
        expect((await post('/world/start', { ...request, loadToken: null })).status).toBe(428);
        expect((await post('/world/start', { ...request, expectedProfileRevision: 99 })).status).toBe(409);
        expect((await post('/world/start', { ...request, options: { transcript: 'Forged' } })).status).toBe(400);
        const queued = await post('/world/start', request); expect(queued.status).toBe(202);
        expect((await post('/world/start', request)).body).toEqual(queued.body);
        for (let i = 0; i < 100 && multihog.getGenerationRun(queued.body.runId).status !== 'finalized'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        const result = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(result).toMatchObject({ mode: 'manual', agentKind: 'world-progression', status: 'finalized',
            assistantMessageId: null, draft: null, jobs: [expect.objectContaining({ output: expect.objectContaining({ ok: true }) })] });
        expect(JSON.stringify(result)).not.toMatch(/fixture-secret|Private tariff instruction/);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(captures.map(row => row.purpose)).toEqual(['world-progression']);
    });

    test('library Player Card HTTP installs an immutable record and queues a server-composed targeted Tracker task', async () => {
        const global = multihog.getComponent('global', 'current', 'global-config');
        const library = multihog.commitNpcLibrary({ expectedRevision: global.revision, mutationId: 'http-library',
            operations: [{ op: 'create', name: 'Sera Venn', content: 'A patient merchant.', keys: ['Captain Venn'] }] });
        const libraryId = library.affectedIds[0], input = { chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedTrackerRevision: multihog.getComponent('campaign', chat.chatId, 'tracker').revision,
            expectedGlobalRevision: library.revision, libraryId, loadToken: chat.loadToken, mutationId: 'http-player-card' };
        const install = async body => {
            const response = await fetch(`${url.replace('/api/generation', '/api/multihog')}/npc-library/player-card`,
                { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        expect((await install({ ...input, loadToken: '' })).status).toBe(428);
        const saved = await install(input); expect(saved.status).toBe(200);
        expect(saved.body).toMatchObject({ libraryId, value: { playerCharacter: { name: 'Sera Venn', bio: 'A patient merchant.' } } });
        expect(await install(input)).toEqual(saved);
        const queued = await post('/tracker/start', { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'http-library-tracker', profileId: 'http-profile', expectedProfileRevision: 1, options: {
                mode: 'library-player', libraryId, expectedGlobalRevision: saved.body.globalRevision, expectedTrackerRevision: saved.body.revision } });
        expect(queued.status).toBe(202);
        for (let i = 0; i < 100 && multihog.getGenerationRun(queued.body.runId).status !== 'finalized'; i++) await new Promise(resolve => setTimeout(resolve, 10));
        expect(multihog.getGenerationRun(queued.body.runId).status).toBe('finalized');
        expect(captures).toHaveLength(1); expect(captures[0].purpose).toBe('state-tracker');
        expect(JSON.stringify(captures[0].messages)).toContain('A patient merchant.');
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
    });

    test('manual Tracker route uses revisioned committed inputs and never adds chat messages', async () => {
        const request = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'http-manual-tracker', profileId: 'http-profile', expectedProfileRevision: 1,
            options: { mode: 'direct', instruction: 'Review the committed state.' } };
        expect((await post('/tracker/start', { ...request, loadToken: null })).status).toBe(428);
        const queued = await post('/tracker/start', request);
        expect(queued.status).toBe(202);
        expect((await post('/tracker/start', request)).body).toEqual(queued.body);
        for (let i = 0; i < 100 && multihog.getGenerationRun(queued.body.runId).status !== 'finalized'; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        const result = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(result).toMatchObject({ mode: 'manual', status: 'finalized', assistantMessageId: null, draft: null });
        expect(JSON.stringify(result)).not.toContain('Review the committed state.');
        expect(JSON.stringify(result)).not.toContain('fixture-secret');
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(captures).toHaveLength(1);
        expect(captures[0].purpose).toBe('state-tracker');
    });

    test.each([['Evolution', 'evolution', 'map-evolution'], ['Updater', 'updater', 'map-updater']])
    ('manual %s HTTP queue uses scoped IDs, revision guards and no Narrator message', async (_label, route, kind) => {
        lore.replaceBook('Atlas', { entries: { 0: { uid: 0, comment: 'Old Ward', key: ['Old Ward'],
            extensions: { rpgCategory: 'LOC' }, content: '[MAP]\n' + JSON.stringify({ version: 3,
                site: 'Old Ward', kind: 'SETTLEMENT', areas: [{ id: 'square', name: 'Square',
                    knowledge: 'KNOWN', geometry: ['Empty square.'], connections: [] }], assets: [] }) + '\n[/MAP]' } } },
        { scopeId: chat.chatId });
        const siteId = lore.catalog({ scopeId: chat.chatId })[0].id;
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: 0, mutationId: 'seed-time', operations: [{ type: 'set', path: 'currentMemo',
                value: '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]' }] });
        const request = { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'http-evolution', profileId: 'http-profile', expectedProfileRevision: 1,
            options: { ...(route === 'updater' ? { siteId } : { siteIds: [siteId] }), instruction: 'Review the empty square.' } };
        expect((await post(`/${route}/start`, { ...request, loadToken: null })).status).toBe(428);
        expect((await post(`/${route}/start`, { ...request, expectedProfileRevision: 99 })).status).toBe(409);
        const queued = await post(`/${route}/start`, request);
        expect(queued.status).toBe(202);
        expect((await post(`/${route}/start`, request)).body).toEqual(queued.body);
        for (let i = 0; i < 100 && multihog.getGenerationRun(queued.body.runId).status !== 'finalized'; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        const result = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(result).toMatchObject({ mode: 'manual', agentKind: kind, status: 'finalized',
            assistantMessageId: null, draft: null });
        expect(JSON.stringify(result)).not.toMatch(/fixture-secret|Review the empty square/);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(captures.map(capture => capture.purpose)).toEqual([kind]);
    });

    test('Testing Ground HTTP time writes require revisions and retry without applying twice', async () => {
        const target = url.replace(/\/generation$/, '/multihog/evolution/sandbox/commit');
        const send = async body => {
            const response = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        const request = { chatId: chat.chatId, mutationId: 'sandbox-http',
            expectedRevisions: { tracker: 0, map: 0, scheduler: 0, 'campaign-config': 0 },
            command: { type: 'set-time', timeLabel: '06:00 AM, Day 2' } };
        expect((await send({ ...request, expectedRevisions: null })).status).toBe(428);
        const result = await send(request);
        expect(result.status).toBe(200);
        expect(result.body).toMatchObject({ ok: true, componentRevisions: { tracker: 1 } });
        expect(await send(request)).toEqual(result);
        expect((await send({ ...request, mutationId: 'stale-sandbox' })).status).toBe(409);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(captures).toEqual([]);
    });

    test('Evolution history HTTP reads are scoped and clears require revisions', async () => {
        const base = url.replace(/\/generation$/, '/multihog/evolution/history');
        const send = async (action, body) => {
            const response = await fetch(`${base}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        const view = await send('list', { chatId: chat.chatId });
        expect(view).toMatchObject({ status: 200, body: { chatId: chat.chatId, history: [] } });
        expect((await send('clear', { chatId: chat.chatId, mutationId: 'clear-no-revisions' })).status).toBe(428);
        const request = { chatId: chat.chatId, mutationId: 'clear-http', expectedRevisions: view.body.expectedRevisions };
        const cleared = await send('clear', request);
        expect(cleared).toMatchObject({ status: 200, body: { ok: true, affectedIds: [] } });
        expect(await send('clear', request)).toEqual(cleared);
        expect((await send('undo', { ...request, mutationId: 'missing-history', id: 'not-found', token: 'wrong' })).status).toBe(409);
    });

    test('active-turn discovery is chat-scoped, sanitized, and excludes completed turns', async () => {
        expect((await fetch(`${url}/active`)).status).toBe(400);
        expect((await fetch(`${url}/active?chatId=missing`)).status).toBe(404);
        const empty = await fetch(`${url}/active?chatId=${chat.chatId}`);
        expect(empty.headers.get('cache-control')).toBe('no-store');
        expect(await empty.json()).toEqual({ run: null });
        const queued = await queue(); await started;
        const active = await (await fetch(`${url}/active?chatId=${chat.chatId}`)).json();
        expect(active.run).toMatchObject({ id: queued.body.runId, chatId: chat.chatId, status: 'streaming',
            loadToken: expect.any(String), draft: { payload: { mes: partial } } });
        expect(JSON.stringify(active)).not.toMatch(/fixture-secret|secretRefs|promptSnapshot/);
        const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
        expect(await (await fetch(`${url}/active?chatId=${other.chatId}`)).json()).toEqual({ run: null });
        release();
        await (await fetch(`${url}/${queued.body.runId}/events`)).text();
        expect(await (await fetch(`${url}/active?chatId=${chat.chatId}`)).json()).toEqual({ run: null });
    }, 15_000);

    test('prompt inspection HTTP reads only a loaded immutable message and omits secret/profile configuration', async () => {
        const queued = await queue(); await started; release();
        expect(await (await fetch(`${url}/${queued.body.runId}/events`)).text()).toContain('"status":"finalized"');
        const run = multihog.getGenerationRun(queued.body.runId), loaded = chats.getLoadIdentity(chat.chatId);
        const input = { chatId: chat.chatId, expectedRevision: loaded.revision, loadToken: loaded.loadToken, messageId: run.assistantMessageId };
        const response = await fetch(`${url}/prompts/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
        expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
        const view = await response.json();
        expect(view).toMatchObject({ available: true, runId: run.id, chatId: chat.chatId, messageId: run.assistantMessageId });
        expect(view.messages.some(message => message.content.includes('Proceed.'))).toBe(true);
        expect(JSON.stringify(view)).not.toMatch(/fixture-secret|secretRefs|api_key_openai|Authorization/);
        expect((await post('/prompts/read', { ...input, runId: run.id })).status).toBe(400);
        expect((await post('/prompts/read', { ...input, loadToken: '' })).status).toBe(428);
    }, 15_000);

    test('saved profiles use revisioned HTTP contracts and remain frozen in queued runs', async () => {
        const base = url.replace(/\/generation$/, '/multihog');
        const profileMutation = async (action, body) => {
            const response = await fetch(`${base}/profiles/${action}`, { method: 'POST',
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
            return { status: response.status, body: await response.json() };
        };
        const listed = await fetch(`${base}/profiles`);
        expect(listed.headers.get('cache-control')).toBe('no-store');
        expect((await listed.json()).profiles).toHaveLength(1);
        expect(await profileMutation('save', { name: 'Unrevisioned', provider: 'openai', mutationId: 'no-revision' }))
            .toMatchObject({ status: 400, body: { code: 'INVALID_PROFILE' } });
        const queued = await queue(); await started;
        const rename = { id: 'http-profile', name: 'Renamed', provider: 'openai', config: { model: 'new-model' },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 1, mutationId: 'rename-profile' };
        expect(await profileMutation('save', rename)).toMatchObject({ status: 200, body: { id: 'http-profile', revision: 2 } });
        expect(await profileMutation('save', rename)).toMatchObject({ status: 200, body: { revision: 2 } });
        expect(await profileMutation('save', { ...rename, mutationId: 'stale-profile' }))
            .toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        expect(await profileMutation('save', { ...rename, id: 'leaky', expectedRevision: 0, mutationId: 'leaky-profile',
            config: { headers: { 'X-API-Key': 'fixture-secret' } } }))
            .toMatchObject({ status: 400, body: { code: 'SECRET_VALUE_REJECTED' } });
        expect(await profileMutation('delete', { id: 'http-profile', expectedRevision: 2, mutationId: 'delete-profile' }))
            .toMatchObject({ status: 200, body: { deleted: true } });
        const frozen = multihog.getGenerationRun(queued.body.runId).profile;
        expect(frozen.config.model).toBe('frozen-model');
        expect(frozen.secretRefs).toEqual({ apiKey: 'api_key_openai' });
        release();
        expect(await (await fetch(`${url}/${queued.body.runId}/events`)).text()).toContain('"status":"finalized"');
        const status = await fetch(`${url}/${queued.body.runId}`);
        expect(status.status).toBe(200);
        const result = await status.json();
        expect(result.status).toBe('finalized');
        expect(JSON.stringify(result)).not.toContain('fixture-secret');
        expect((await (await fetch(`${base}/profiles`)).json()).profiles).toEqual([]);
    }, 15_000);

    test('the real lifecycle route and browser subscriber adopt commits and reload on retention gaps', async () => {
        const base = url.replace(/\/generation$/, '/multihog');
        const bootstrap = async () => {
            const response = await fetch(`${base}/bootstrap`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chatId: chat.chatId }) });
            expect(response.status).toBe(200);
            return response.json();
        };
        const initial = await bootstrap();
        const adopted = [];
        let reset = 0;
        const subscriber = createLifecycleFeed({ cursor: initial.eventCursor, schedule: () => 0,
            readPage: async after => {
                const response = await fetch(`${base}/events?after=${after}`);
                expect(response.headers.get('cache-control')).toBe('no-store');
                return response.json();
            },
            onEvents: events => adopted.push(...events),
            onReset: async () => { reset++; return (await bootstrap()).eventCursor; },
            onError: error => { throw error; },
        });
        subscriber.start();
        const committed = await fetch(`${base}/runtime/power`, { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: 0,
                mutationId: 'http-config', chatId: '', enabled: false }) });
        expect(committed.status).toBe(200);
        await subscriber.poll();
        await subscriber.poll();
        expect(adopted.map(event => event.mutationId)).toEqual(['http-config']);
        expect(adopted[0]).toMatchObject({ type: 'global:changed', componentRevisions: { 'global-config': 1 } });
        const invalid = await fetch(`${base}/events?after=-1`);
        expect(invalid.status).toBe(400);
        const insert = multihog.database.prepare(`INSERT INTO multihog_lifecycle_events(event_type, mutation_id, committed_at)
            VALUES ('fixture:older', ?, 1)`);
        for (let index = 0; index < 2_005; index++) insert.run(`fixture:${index}`);
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 1,
            mutationId: 'http-retention', operations: [{ type: 'set', path: 'enabled', value: true }] });
        await subscriber.poll();
        expect(reset).toBe(1);
        expect(subscriber.cursor).toBe(multihog.eventCursor());
        expect(adopted.map(event => event.mutationId)).toEqual(['http-config']);
        subscriber.stop();
    });

    test('streams provider text over HTTP while the SQLite draft is still empty', async () => {
        initialText = 'Live before checkpoint. ';
        const queued = await queue();
        await started;
        const controller = new AbortController();
        controllers.push(controller);
        const response = await fetch(`${url}/${queued.body.runId}/events`, { signal: controller.signal });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let wire = '';
        while (!wire.includes(initialText)) {
            const chunk = await reader.read();
            expect(chunk.done).toBe(false);
            wire += decoder.decode(chunk.value, { stream: true });
        }
        expect(wire).toContain('event: generation:preview');
        expect(multihog.getGenerationRun(queued.body.runId).draft.payload.mes).toBeFalsy();
        release();
        while (!(await reader.read()).done) { /* Drain the stream through finalization. */ }
        expect(multihog.getGenerationRun(queued.body.runId).assistantMessage.payload.mes).toBe(`${initialText}Completed.`);
    });

    test('disconnect, worker restart, and SSE reconnect publish one canonical reply and finish its barrier', async () => {
        const queued = await queue();
        expect(queued.status).toBe(202);
        const firstRequest = await started;
        const controller = new AbortController(); controllers.push(controller);
        const response = await fetch(`${url}/${queued.body.runId}/events`, { signal: controller.signal });
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let wire = '';
        while (!wire.includes(partial)) {
            const chunk = await reader.read();
            expect(chunk.done).toBe(false);
            wire += decoder.decode(chunk.value, { stream: true });
        }
        expect(wire).toContain('generation:snapshot');
        const cursor = [...wire.matchAll(/^id: (\d+)/gm)].at(-1)?.[1] || '0';
        controller.abort();
        // Losing the subscriber does not abort the server-owned job.
        expect(firstRequest.signal.aborted).toBe(false);
        expect(multihog.getGenerationRun(queued.body.runId).draft.payload.mes).toBe(partial);
        close();
        expect(firstRequest.signal.aborted).toBe(true);
        await new Promise(resolve => setImmediate(resolve));
        started = new Promise(resolve => { announce = resolve; });
        open();
        multihog.saveGenerationProfile({ id: 'http-profile', name: 'HTTP profile', provider: 'openai',
            config: { model: 'changed-model' }, secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 1, mutationId: 'change-profile' });
        const oldJob = queued.body.narratorJobId;
        multihog.database.prepare('UPDATE multihog_generation_jobs SET lease_expires_at = 0 WHERE id = ?').run(oldJob);
        multihog.claimNextJob({ kinds: ['narrator'] });
        multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(oldJob);
        const secondRequest = await started;
        expect(secondRequest.profile.config.model).toBe('frozen-model');
        expect(secondRequest.messages).toEqual(firstRequest.messages);
        expect(captures.filter(request => request.purpose === 'narrator')).toHaveLength(2);
        const resumed = await fetch(`${url}/${queued.body.runId}/events`, { headers: { 'Last-Event-ID': cursor } });
        release();
        const completedWire = await resumed.text();
        expect(completedWire).toContain('"status":"finalized"');
        expect(completedWire).not.toContain('fixture-secret');
        const snapshot = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(snapshot.assistantMessage.payload.mes).toBe(`${partial}Completed.`);
        expect(snapshot.jobs.every(job => ['succeeded', 'waived'].includes(job.status))).toBe(true);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(2);
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    }, 15_000);

    test('the public abort route cancels the actual worker instead of only changing its database status', async () => {
        const queued = await queue();
        const request = await started;
        for (const action of ['abort', 'retry', 'continue-stale', 'client-tool']) {
            expect(await post(`/${queued.body.runId}/${action}`))
                .toMatchObject({ status: 428, body: { code: 'REVISION_CONTRACT_REQUIRED' } });
        }
        const stale = await post(`/${queued.body.runId}/abort`, { expectedRevision: chat.revision, mutationId: 'stale-stop' });
        expect(stale).toMatchObject({ status: 409, body: { code: 'REVISION_CONFLICT' } });
        expect(request.signal.aborted).toBe(false);
        const body = { expectedRevision: queued.body.revision, mutationId: 'stop-turn' };
        const result = await post(`/${queued.body.runId}/abort`, body);
        expect(result.status).toBe(200);
        expect(request.signal.aborted).toBe(true);
        expect((await post(`/${queued.body.runId}/abort`, body)).body.aborted).toBe(true);
        expect(JSON.stringify(result.body)).not.toMatch(/secretRefs|promptSnapshot|fixture-secret/);
        const snapshot = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(snapshot.status).toBe('aborted');
        expect(snapshot.draft).toBeNull();
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
    });

    test('the public abort route cancels a running post-turn agent when cancelPostTurn is explicitly requested', async () => {
        let announceTracker, releaseTracker;
        const trackerStarted = new Promise(resolve => { announceTracker = resolve; });
        holdTracker = request => {
            announceTracker(request);
            return new Promise(resolve => {
                releaseTracker = resolve;
                request.signal.addEventListener('abort', resolve, { once: true });
            });
        };
        const queued = await queue();
        await started;
        release();
        const trackerRequest = await trackerStarted;
        try {
            const rev = chats.getChat(chat.chatId).revision;
            expect(await post(`/${queued.body.runId}/abort`, { expectedRevision: rev, mutationId: 'accidental-stop' }))
                .toMatchObject({ status: 409, body: { code: 'TURN_BARRIER_ABORT_REJECTED' } });
            expect(trackerRequest.signal.aborted).toBe(false);
            const explicit = await post(`/${queued.body.runId}/abort`, {
                expectedRevision: rev, mutationId: 'explicit-post-turn-stop', cancelPostTurn: true,
            });
            expect(explicit.status).toBe(200);
            expect(explicit.body.aborted).toBe(true);
            expect(explicit.body.run.status).toBe('aborted');
            expect(trackerRequest.signal.aborted).toBe(true);
            expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
            expect(chats.getChat(chat.chatId).messages).toHaveLength(2);
        } finally { releaseTracker?.(); }
    });
});
