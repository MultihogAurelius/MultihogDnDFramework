import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { extractDungeonMapSection, parseDungeonMapDocument } from '../public/scripts/extensions/multihog/dungeon-reality.js';
import { LOCATION_MAPPING_SECTION_TAG } from '../public/scripts/extensions/multihog/src/state/section-enabled.js';
import { MULTIHOG_COMPONENTS } from '../public/scripts/multihog/schema-registry.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { MultihogRepository } from '../src/multihog/repository.js';

const SECRET = 'sk-test-secret-value';
const PREFIX = 'TestCamp';
const SITE = 'Hall of Bones';
const OCCUPANCY = {
    operation_id: 'occ-test-001',
    operations: [{
        op: 'SET_AREA',
        area_id: 'ossuary',
        knowledge: 'VISITED',
        geometry_append: ['The party tracks mud onto the ossuary floor.'],
        evidence: 'CONFIRMED',
        cause: 'The party entered the ossuary.',
    }],
};

function scriptedProvider(events, capture = {}) {
    return {
        async *dispatch(request) {
            capture.last = request;
            capture.requests = capture.requests || [];
            capture.requests.push(request);
            for (const event of events) yield event;
        },
    };
}

function occupancyRequest(capture) {
    return (capture.requests || []).find(request =>
        (request.messages || []).some(message => String(message.content || '').includes('UPDATE THE ATTACHED MAP')));
}

describe('server-owned Map Updater execution', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;

    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
    }

    function close() {
        multihog?.close(); multihog = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    }

    function readSecret(_directories, key) {
        return key === 'api_key_openrouter' ? SECRET : '';
    }

    function commit(component, operations, mutationId) {
        const current = multihog.getComponent('campaign', chat.chatId, component);
        return multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component,
            expectedRevision: current.revision,
            mutationId,
            operations,
        });
    }

    function seedLocationsBook() {
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
            { type: 'set', path: 'routerCampaignPrefix', value: PREFIX },
        ], 'seed-prefix');
        lore.replaceBook(`${PREFIX}_Locations`, {
            entries: {
                0: {
                    uid: 0,
                    key: [SITE],
                    comment: SITE,
                    content: `[CORE]\nA bone-lined hall.\n[/CORE]\n[MAP]\n${JSON.stringify({
                        version: 3,
                        site: SITE,
                        kind: 'DUNGEON',
                        areas: [{
                            id: 'ossuary',
                            name: 'Ossuary',
                            knowledge: 'UNREVEALED',
                            geometry: ['Dust and stacked femurs.'],
                            connections: [],
                        }],
                        assets: [],
                    }, null, 2)}\n[/MAP]`,
                    extensions: { rpgCategory: 'LOC' },
                },
            },
        }, { scopeId: chat.chatId });
    }

    function mapDocument() {
        const book = lore.getBook(`${PREFIX}_Locations`);
        const entry = Object.values(book.entries)[0];
        return parseDungeonMapDocument(extractDungeonMapSection(entry.content), SITE).document;
    }

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-map-updater-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({
            kind: 'character', ownerKey: 'sera', name: 'Campaign',
            messages: [], mutationId: 'create-chat',
        });
        fs.writeFileSync(path.join(directories.root, 'secrets.json'), JSON.stringify({ api_key_openrouter: SECRET }));
        commit(MULTIHOG_COMPONENTS.TRACKER, [
            { type: 'set', path: 'currentMemo', value: '[TIME]\nDay 1, 06:00\n[/TIME]' },
        ], 'seed-memo');
    });

    afterEach(() => {
        close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function queue() {
        const profile = multihog.saveGenerationProfile({
            name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'create-profile',
        });
        return chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'queue-map-updater-turn',
            userMessage: { name: 'Player', is_user: true, mes: 'Enter the ossuary.' },
            profileId: profile.id,
        });
    }

    function finalizeTurn() {
        const queued = queue();
        const pre = multihog.claimNextJob();
        multihog.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({
            runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-map-updater-turn',
            payload: {
                name: 'Narrator',
                is_user: false,
                mes: `Cormac steps into the ossuary.\n\n(Location: ${SITE})`,
            },
        });
        return queued;
    }

    function worker(events, capture = {}) {
        return new GenerationCoordinator(multihog, {
            chats, lore, directories, readSecret,
            provider: scriptedProvider(events, capture),
        });
    }

    test('skips occupancy when location mapping is off', async () => {
        seedLocationsBook();
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [{
            type: 'set', path: 'syspromptModules', value: { [LOCATION_MAPPING_SECTION_TAG]: false },
        }], 'mapping-off');
        const capture = {};
        const queued = finalizeTurn();
        await worker([
            { type: 'delta', text: JSON.stringify(OCCUPANCY) },
            { type: 'done', finishReason: 'stop' },
        ], capture).waitForIdle();
        const job = multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'map-updater');
        expect(job.required).toBe(true);
        expect(job).toMatchObject({
            status: 'succeeded',
            output: expect.objectContaining({ skipped: 'location_mapping_off', changed: false }),
        });
        expect(occupancyRequest(capture)).toBeUndefined();
        expect(mapDocument().areas[0].knowledge).toBe('UNREVEALED');
    });

    test('skips occupancy when the cadence watermark says it is not due', async () => {
        seedLocationsBook();
        const queued = finalizeTurn();
        commit(MULTIHOG_COMPONENTS.SCHEDULER, [
            { type: 'set', path: 'mapUpdaterLastRunChatLength', value: chats.getChat(chat.chatId).messages.length },
        ], 'seed-watermark');
        const capture = {};
        await worker([
            { type: 'delta', text: JSON.stringify(OCCUPANCY) },
            { type: 'done', finishReason: 'stop' },
        ], capture).waitForIdle();
        const job = multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'map-updater');
        expect(job.required).toBe(true);
        expect(job).toMatchObject({
            status: 'succeeded',
            output: expect.objectContaining({ skipped: 'not_due', changed: false }),
        });
        expect(occupancyRequest(capture)).toBeUndefined();
        expect(mapDocument().areas[0].knowledge).toBe('UNREVEALED');
    });

    test('occupancy uses the Narrator profile and commits lore plus watermarks', async () => {
        seedLocationsBook();
        const capture = {};
        const queued = finalizeTurn();
        await worker([
            { type: 'delta', text: JSON.stringify(OCCUPANCY) },
            { type: 'done', finishReason: 'stop' },
        ], capture).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        const updater = run.jobs.find(job => job.kind === 'map-updater');
        expect(updater.required).toBe(true);
        expect(updater).toMatchObject({
            status: 'succeeded',
            output: expect.objectContaining({ changed: true, ok: true }),
        });
        const request = occupancyRequest(capture);
        expect(request.profile.config.model).toBe('test/model');
        expect(request.profile.config.stream).toBe(false);
        expect(JSON.stringify(request.messages)).toContain(SITE);
        expect(JSON.stringify(request.messages)).not.toContain(SECRET);
        const ossuary = mapDocument().areas.find(area => area.id === 'ossuary');
        expect(ossuary.knowledge).toBe('VISITED');
        expect(ossuary.geometry).toEqual(expect.arrayContaining(['The party tracks mud onto the ossuary floor.']));
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value)
            .toMatchObject({ mapUpdaterLastRunChatLength: 2 });
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.MAP).value)
            .toMatchObject({ mapUpdaterLastSiteRoot: SITE });
    });

    test('does not redirect map mutations when the campaign scope changes during the provider call', async () => {
        seedLocationsBook();
        const queued = finalizeTurn();
        let changed = false;
        const provider = { async *dispatch(request) {
            const occupancy = request.messages.some(message => String(message.content).includes('UPDATE THE ATTACHED MAP'));
            if (occupancy && !changed) {
                changed = true;
                commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
                    { type: 'set', path: 'lorebookScopeId', value: 'future-scope' },
                ], 'scope-change-during-provider');
            }
            yield { type: 'delta', text: occupancy ? JSON.stringify(OCCUPANCY) : 'NO_CHANGES_DETECTED' };
            yield { type: 'done', finishReason: 'stop' };
        } };
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider }).waitForIdle();
        expect(changed).toBe(true);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'map-updater').status).toBe('succeeded');
        expect(mapDocument().areas[0].knowledge).toBe('VISITED');
        expect(lore.listScopeBooks(chat.chatId)).toContain(`${PREFIX}_Locations`);
        expect(lore.listHistory('future-scope')).toHaveLength(0);
        expect(lore.listScopeBooks('future-scope')).toHaveLength(0);
    });

    test('treats a noop occupancy pass as a successful no-op and stamps the watermark', async () => {
        seedLocationsBook();
        const queued = finalizeTurn();
        await worker([
            { type: 'delta', text: '{"noop":true}' },
            { type: 'done', finishReason: 'stop' },
        ]).waitForIdle();
        const job = multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'map-updater');
        expect(job.required).toBe(true);
        expect(job).toMatchObject({
            status: 'succeeded',
            output: expect.objectContaining({ changed: false, noop: true }),
        });
        expect(mapDocument().areas[0].knowledge).toBe('UNREVEALED');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value)
            .toMatchObject({ mapUpdaterLastRunChatLength: 2 });
    });

    test('treats an empty occupancy response as succeeded without failing the turn', async () => {
        seedLocationsBook();
        const queued = finalizeTurn();
        await worker([{ type: 'done', finishReason: 'stop' }]).waitForIdle();
        const job = multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'map-updater');
        expect(job.required).toBe(true);
        expect(job).toMatchObject({
            status: 'succeeded',
            output: expect.objectContaining({ changed: false, skipped: 'empty-response' }),
        });
        expect(multihog.getGenerationRun(queued.runId).status).not.toBe('barrier_failed');
        expect(mapDocument().areas[0].knowledge).toBe('UNREVEALED');
    });
});
