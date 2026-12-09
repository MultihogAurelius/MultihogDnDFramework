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
import { publicGenerationRun } from '../src/multihog/generation-event-stream.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { write as writeCharacterCard } from '../src/character-card-parser.js';

const SECRET = 'sk-test-secret-value';
const PREFIX = 'TestCamp';
const SITE = 'Ashen Cistern';
const ENTRANCE = 'Gate Landing';

const TOOL_ARGS = {
    site: SITE,
    entrance: ENTRANCE,
    kind: 'DUNGEON',
    scale: 'SMALL',
    threat: 'HIGH',
    prompt: 'A flooded cistern under the ford with four connected chambers.',
    brief_description: 'A flooded cistern of four linked chambers.',
};

function passage(to, detail) {
    return { to, state: 'OPEN', detail };
}

const TOPOLOGY = {
    version: 3,
    site: SITE,
    kind: 'DUNGEON',
    threat: 'HIGH',
    areas: [
        {
            id: 'gate-landing',
            name: ENTRANCE,
            knowledge: 'VISITED',
            geometry: ['A damp stair landing above black water.'],
            connections: [passage('outer-hall', 'A worn stone corridor.')],
        },
        {
            id: 'outer-hall',
            name: 'Outer Hall',
            knowledge: 'UNREVEALED',
            geometry: ['A long flagstone hall with a low ceiling.'],
            connections: [
                passage('gate-landing', 'A worn stone corridor.'),
                passage('side-alcove', 'A low arched niche.'),
                passage('rear-vault', 'A descending stair.'),
            ],
        },
        {
            id: 'side-alcove',
            name: 'Side Alcove',
            knowledge: 'UNREVEALED',
            geometry: ['A shallow storage alcove cut into the rock.'],
            connections: [passage('outer-hall', 'A low arched niche.')],
        },
        {
            id: 'rear-vault',
            name: 'Rear Vault',
            knowledge: 'UNREVEALED',
            geometry: ['A barrel-vaulted chamber at the waterline.'],
            connections: [passage('outer-hall', 'A descending stair.')],
        },
    ],
};

function blob(request) {
    return (request.messages || []).map(message => String(message.content || '')).join('\n');
}

function scriptedArchitectProvider(capture = {}, mapTopology = TOPOLOGY) {
    return {
        async *dispatch(request) {
            capture.last = request;
            capture.requests = capture.requests || [];
            capture.requests.push(request);
            const text = blob(request);
            if (text.includes('CREATE ONE PRIVATE TOPOLOGY') || text.includes('TOPOLOGY CORRECTION PASS')) {
                const topology = structuredClone(mapTopology);
                if (/[Ee]ntrance knowledge: UNREVEALED/.test(text)) topology.areas[0].knowledge = 'UNREVEALED';
                yield { type: 'delta', text: JSON.stringify(topology) };
                yield { type: 'done', finishReason: 'stop' };
                return;
            }
            if (text.includes('POPULATE ONE LOCKED PRIVATE MAP') || text.includes('CONTENT CORRECTION PASS')) {
                yield { type: 'delta', text: JSON.stringify({ assets: [] }) };
                yield { type: 'done', finishReason: 'stop' };
                return;
            }
            if (!capture.narratorStarted) {
                capture.narratorStarted = true;
                yield {
                    type: 'tool_call',
                    id: 'map-1',
                    name: 'CreateAreaMap',
                    arguments: JSON.stringify(TOOL_ARGS),
                };
                yield { type: 'done', finishReason: 'stop' };
                return;
            }
            yield { type: 'delta', text: 'Cormac steps onto the damp landing.' };
            yield { type: 'done', finishReason: 'stop' };
        },
    };
}

describe('server-owned CreateAreaMap tool', () => {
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

    function seedPrefix() {
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [
            { type: 'set', path: 'routerCampaignPrefix', value: PREFIX },
        ], 'seed-prefix');
    }

    function seedExistingMap() {
        seedPrefix();
        lore.replaceBook(`${PREFIX}_Locations`, {
            entries: {
                0: {
                    uid: 0,
                    key: [SITE],
                    comment: SITE,
                    content: `[CORE]\nA mapped cistern.\n[/CORE]\n[MAP]\n${JSON.stringify({ ...TOPOLOGY, assets: [] }, null, 2)}\n[/MAP]`,
                    extensions: { rpgCategory: 'LOC' },
                },
            },
        }, { scopeId: chat.chatId });
    }

    function mapDocument() {
        const maps = lore.listMaps({ scopeId: chat.chatId });
        return maps[0]?.document || null;
    }

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-map-architect-'));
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
            mutationId: 'queue-map-architect-turn',
            userMessage: { name: 'Player', is_user: true, mes: 'Enter the cistern.' },
            profileId: profile.id,
        });
    }

    function worker(capture = {}) {
        return new GenerationCoordinator(multihog, {
            chats, lore, directories, readSecret,
            provider: scriptedArchitectProvider(capture),
        });
    }

    function manualRequest(options = TOOL_ARGS) {
        const profile = multihog.saveGenerationProfile({ name: 'Manual architect', provider: 'openrouter',
            config: { model: 'manual/model' }, secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0, mutationId: 'manual-profile' });
        return { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            profileId: profile.id, expectedProfileRevision: profile.revision, mutationId: 'manual-map', options };
    }

    function briefProvider(capture = {}, brief = null, topology = TOPOLOGY) {
        const scripted = scriptedArchitectProvider(capture, topology);
        const { site: ignored, ...defaults } = TOOL_ARGS;
        return { async *dispatch(input) {
            if (input.purpose === 'map-architect:brief') {
                capture.requests ||= []; capture.requests.push(input);
                yield { type: 'delta', text: JSON.stringify(brief || { ...defaults, keywords: ['old cistern'] }) };
                yield { type: 'done', finishReason: 'stop' };
            } else yield* scripted.dispatch(input);
        } };
    }

    function seedCharacter(filename, fields = {}) {
        const directory = path.join(directories.root, 'characters');
        fs.mkdirSync(directory, { recursive: true });
        const image = fs.readFileSync(new URL('../public/img/user-default.png', import.meta.url));
        fs.writeFileSync(path.join(directory, filename), writeCharacterCard(image, JSON.stringify({
            spec: 'chara_card_v2', data: { name: 'Sera', description: 'Established card canon.', ...fields } })));
    }

    function referenceCatalog(mutationId = 'reference-catalog') {
        return chats.architectReferenceCatalog({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId });
    }

    test('reference catalog registers immutable card owners idempotently without returning private card bodies', () => {
        seedCharacter('Hero.png', { description: 'PRIVATE selected card canon.' });
        const catalog = referenceCatalog();
        expect(referenceCatalog()).toEqual(catalog);
        expect(catalog.characters).toEqual([expect.objectContaining({ name: 'Sera',
            id: expect.stringMatching(/^[0-9a-f-]{36}$/), checksum: expect.stringMatching(/^[0-9a-f]{64}$/) })]);
        expect(JSON.stringify(catalog)).not.toContain('PRIVATE selected card canon.');
        expect(catalog.issues).toEqual([]);
        expect(chats.resolveOwner('character', 'Hero').id).toBe(catalog.characters[0].id);
        const receipt = multihog.database.prepare("SELECT response_json FROM chat_mutation_receipts WHERE mutation_id = 'reference-catalog'").get();
        expect(Buffer.byteLength(receipt.response_json)).toBeLessThan(1024);
        expect(receipt.response_json).not.toMatch(/Sera|characters|checksum/);
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: chat.revision, messages: [] });
    });

    test('selected native card text is frozen by owner UUID through rename, edit and restart', async () => {
        seedCharacter('Hero.png', { description: 'Frozen old canon.', mes_example: 'Frozen dialogue.', creator_notes: 'Frozen creator note.' });
        const id = referenceCatalog().characters[0].id;
        const queued = chats.queueArchitectTask(manualRequest({ mode: 'infer', site: SITE, referenceCharacterIds: [id], lookback: 0 }));
        fs.renameSync(path.join(directories.root, 'characters', 'Hero.png'), path.join(directories.root, 'characters', 'Renamed.png'));
        chats.renameOwner({ kind: 'character', oldKey: 'Hero', newKey: 'Renamed', mutationId: 'rename-card' });
        seedCharacter('Renamed.png', { name: 'Changed name', description: 'Later replacement canon.' });
        close(); open();
        expect(chats.resolveOwner('character', 'Renamed').id).toBe(id);
        const capture = {};
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider: briefProvider(capture) }).waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(capture.requests).toHaveLength(3);
        for (const request of capture.requests) {
            expect(blob(request)).toContain('Frozen old canon.');
            expect(blob(request)).toContain('Frozen dialogue.');
            expect(blob(request)).toContain('Frozen creator note.');
            expect(blob(request)).not.toContain('Later replacement canon.');
        }
    });

    test('corrupt native cards are reported in the catalog and rejected as selected references', () => {
        fs.mkdirSync(path.join(directories.root, 'characters'), { recursive: true });
        fs.writeFileSync(path.join(directories.root, 'characters', 'Broken.png'), 'Not a PNG');
        expect(referenceCatalog()).toMatchObject({ characters: [], issues: [{ filename: 'Broken.png', code: 'MAP_ARCHITECT_CHARACTER_CORRUPT' }] });
        chats.createChat({ kind: 'character', ownerKey: 'Broken', name: 'Broken owner fixture', mutationId: 'broken-owner' });
        expect(() => chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS, referenceCharacterIds: [chats.resolveOwner('character', 'Broken').id] })))
            .toThrow(expect.objectContaining({ code: 'MAP_ARCHITECT_CHARACTER_CORRUPT' }));
    });

    test('selected character references reject traversal aliases before opening a card', () => {
        chats.createChat({ kind: 'character', ownerKey: '../outside', name: 'Traversal fixture', mutationId: 'traversal-owner' });
        seedCharacter('Hero.png');
        expect(() => chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS, referenceCharacterIds: [chats.resolveOwner('character', '../outside').id] })))
            .toThrow(expect.objectContaining({ code: 'MAP_ARCHITECT_CHARACTER_UNAVAILABLE' }));
    });

    test('a checksum mismatch in a frozen character reference fails before provider dispatch', async () => {
        seedCharacter('Hero.png');
        const id = referenceCatalog().characters[0].id;
        const queued = chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS, referenceCharacterIds: [id] }));
        const row = multihog.database.prepare('SELECT prompt_snapshot_json FROM multihog_generation_runs WHERE id = ?').get(queued.runId);
        const snapshot = JSON.parse(row.prompt_snapshot_json);
        snapshot.manualArchitect.characterReferences[0].text = 'Tampered card context.';
        multihog.database.prepare('UPDATE multihog_generation_runs SET prompt_snapshot_json = ? WHERE id = ?')
            .run(JSON.stringify(snapshot), queued.runId);
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        let dispatched = false;
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret,
            provider: { async *dispatch() { dispatched = true; } } }))
            .rejects.toMatchObject({ code: 'MAP_ARCHITECT_CHARACTER_SNAPSHOT_CORRUPT' });
        expect(dispatched).toBe(false);
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
    });

    test('character reference catalog rejects a junction rather than reading outside its native directory', () => {
        const target = path.join(directories.root, 'linked-target');
        fs.mkdirSync(target);
        fs.symlinkSync(target, path.join(directories.root, 'characters'), 'junction');
        expect(() => referenceCatalog()).toThrow(expect.objectContaining({ code: 'MAP_ARCHITECT_CHARACTER_UNAVAILABLE' }));
    });

    test('oversized card text is reported and cannot be silently truncated into a queued reference', () => {
        seedCharacter('Hero.png', { description: 'x'.repeat(256 * 1024 + 1) });
        expect(referenceCatalog()).toMatchObject({ characters: [], issues: [{ filename: 'Hero.png', code: 'MAP_ARCHITECT_CHARACTER_TOO_LARGE' }] });
        chats.createChat({ kind: 'character', ownerKey: 'Hero', name: 'Oversized card fixture', mutationId: 'oversized-owner' });
        expect(() => chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS,
            referenceCharacterIds: [chats.resolveOwner('character', 'Hero').id] })))
            .toThrow(expect.objectContaining({ code: 'MAP_ARCHITECT_CHARACTER_TOO_LARGE', status: 413 }));
    });

    test('one durable job infers and creates a map from zero-lookback intent without exposing its private brief', async () => {
        const queued = chats.queueArchitectTask(manualRequest({ mode: 'infer', site: SITE,
            instruction: 'A private flooded ruin.', lookback: 0 }));
        const capture = {};
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider: briefProvider(capture) }).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.status).toBe('finalized');
        expect(capture.requests.map(request => request.purpose)).toEqual([
            'map-architect:brief', 'map-architect:topology', 'map-architect:placement']);
        expect(capture.requests[0].messages[1].content).toContain('0 messages; vacuum');
        expect(lore.catalog({ scopeId: chat.chatId })[0].keys).toContain('old cistern');
        expect(JSON.stringify(run.jobs[0].output)).not.toContain('A private flooded ruin.');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: chat.revision, messages: [] });
    });

    const officeFooter = 'A quiet reception.\n\n***(Location: Corver City, Lower Fenn, White Investigations Office)***';
    test.each([
        ['footer alone', officeFooter, 0, '', false],
        ['recent scene and brief', 'You step into White Investigations Office and wait by the desk.', 12, 'A records room behind reception.', false],
        ['footer in a mapped city', officeFooter, 0, '', true],
    ])('maps the current office from %s without a location name in the request', async (_label, mes, lookback, instruction, hasParentMap) => {
        const site = 'White Investigations Office';
        const entrance = 'Reception';
        const footer = 'Corver City, Lower Fenn, White Investigations Office';
        const brief = { ...TOOL_ARGS, site, entrance, kind: 'INTERIOR', threat: 'LOW',
            prompt: 'A quiet investigations office with a reception and a records room.',
            brief_description: 'A quiet investigations office in Lower Fenn.' };
        const topology = { ...TOPOLOGY, site, kind: brief.kind, threat: brief.threat,
            areas: TOPOLOGY.areas.map((area, index) => ({ ...area, name: [entrance, 'Hall', 'Records Room', 'Private Office'][index] })) };
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Current scene', mutationId: 'current-location-chat',
            messages: [{ name: 'Narrator', is_user: false, mes }] });
        const siteRoot = hasParentMap ? `Corver City :: Lower Fenn :: ${site}` : site;
        if (hasParentMap) {
            const parent = { ...TOPOLOGY, site: 'Corver City', kind: 'SETTLEMENT', assets: [],
                areas: TOPOLOGY.areas.map((area, index) => ({ ...area, name: ['Lower Fenn', 'Market', 'Docks', 'Upper Fenn'][index] })) };
            lore.replaceBook('Locations', { entries: { 0: { uid: 0, comment: parent.site, key: [parent.site],
                content: `[MAP]\n${JSON.stringify(parent)}\n[/MAP]`, extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
        }
        const request = manualRequest({ mode: 'current', lookback, instruction });
        const queued = chats.queueArchitectTask(request);
        const capture = {};
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: briefProvider(capture, brief, topology) }).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.status).toBe('finalized');
        expect(run.jobs[0].output).toMatchObject({ ok: true, siteRoot, createdMap: true });
        expect(capture.requests.map(request => request.purpose)).toEqual([
            'map-architect:brief', 'map-architect:topology', 'map-architect:placement']);
        const briefPrompt = blob(capture.requests[0]);
        expect(briefPrompt).toContain('MAP THE PARTY\'S CURRENT LOCATION');
        expect(briefPrompt).toContain(`Latest narrator location footer: ${lookback ? '(none)' : footer}`);
        expect(briefPrompt).toContain(`USER BRIEF\n${instruction || '(none)'}`);
        expect(briefPrompt.includes(lookback ? mes : 'A quiet reception.')).toBe(Boolean(lookback));
        const saved = lore.listMaps({ scopeId: chat.chatId }).find(map => map.siteRoot === siteRoot);
        expect(saved.document).toMatchObject({ kind: 'INTERIOR' });
        expect(saved.document.areas[0]).toMatchObject({ name: entrance, knowledge: 'VISITED' });
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: chat.revision, messages: [expect.objectContaining({ mes })] });

        const reuse = chats.queueArchitectTask({ ...request, mutationId: 'reuse-current-location' });
        capture.requests.length = 0;
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret,
            provider: briefProvider(capture, brief, topology) }).waitForIdle();
        expect(capture.requests.map(dispatch => dispatch.purpose)).toEqual(['map-architect:brief']);
        expect(multihog.getGenerationRun(reuse.runId).jobs[0].output).toMatchObject({
            ok: true, existing: true, changed: false, siteRoot, entryId: saved.entryId,
        });
    });

    test('current location inference rejects a site outside the committed footer', async () => {
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Current scene', mutationId: 'footer-location-chat',
            messages: [{ name: 'Narrator', is_user: false, mes: 'You arrive. (Location: Ward, White Investigations Office)' }] });
        chats.queueArchitectTask(manualRequest({ mode: 'current' }));
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        const capture = {};
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret,
            provider: briefProvider(capture, TOOL_ARGS) })).rejects.toMatchObject({ code: 'MAP_ARCHITECT_BRIEF_INVALID' });
        expect(capture.requests.map(request => request.purpose)).toEqual(['map-architect:brief']);
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
    });

    test('inference reads canonical scoped location and selected book bodies from SQLite at every pass', async () => {
        lore.replaceBook('An atlas with a mutable name', { entries: { 0: { uid: 0, key: [SITE], comment: SITE,
            content: '[CORE]\nEstablished flooded ruin.\n[/CORE]', extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
        const siteId = lore.catalog({ scopeId: chat.chatId })[0].id;
        const bookId = Number(multihog.database.prepare("SELECT id FROM lorebooks WHERE name = 'An atlas with a mutable name'").get().id);
        const queued = chats.queueArchitectTask(manualRequest({ mode: 'infer', siteId, site: 'Do not use this browser label',
            referenceBookIds: [bookId], lookback: 0 }));
        const capture = {};
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider: briefProvider(capture) }).waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(capture.requests).toHaveLength(3);
        for (const request of capture.requests) {
            expect(blob(request)).toContain('Established flooded ruin.');
            expect(blob(request)).not.toContain('Do not use this browser label');
        }
        expect(lore.catalog({ scopeId: chat.chatId })[0].id).toBe(siteId);
        expect(lore.getMap(siteId).document.site).toBe(SITE);
    });

    test('a foreign reference book fails before any job is queued', () => {
        lore.replaceBook('Foreign canon', { entries: {} }, { scopeId: 'foreign-campaign' });
        const bookId = Number(multihog.database.prepare("SELECT id FROM lorebooks WHERE name = 'Foreign canon'").get().id);
        expect(() => chats.queueArchitectTask(manualRequest({ mode: 'infer', site: SITE, referenceBookIds: [bookId] })))
            .toThrow(expect.objectContaining({ code: 'MAP_ARCHITECT_REFERENCE_CONFLICT' }));
        expect(multihog.database.prepare("SELECT count(*) AS n FROM multihog_generation_jobs WHERE kind='map-architect'").get().n).toBe(0);
    });

    test.each([{ entrance: '' }, { kind: 'OBJECT' }, { scale: 'HUGE' }, { threat: 'INVALID' },
        { keywords: [42] }, { map: {} }, { site: 'Different model-selected identity' }])
    ('invalid inferred brief %j cannot start topology or save partial state', async patch => {
        const { site: ignored, ...brief } = TOOL_ARGS;
        chats.queueArchitectTask(manualRequest({ mode: 'infer', site: SITE }));
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        const capture = {};
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret,
            provider: briefProvider(capture, { ...brief, ...patch }) })).rejects.toMatchObject({ code: 'MAP_ARCHITECT_BRIEF_INVALID' });
        expect(capture.requests).toHaveLength(1);
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(multihog.getGenerationRun(job.runId).jobs[0].status).toBe('running');
    });

    test('a scope edit during inference fails before topology instead of adopting a new base', async () => {
        chats.queueArchitectTask(manualRequest({ mode: 'infer', site: SITE }));
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        const capture = {}, scripted = briefProvider(capture);
        const provider = { async *dispatch(input) {
            for await (const event of scripted.dispatch(input)) {
                if (input.purpose === 'map-architect:brief' && event.type === 'done') {
                    lore.replaceBook('Concurrent canon', { entries: {} }, { scopeId: chat.chatId });
                }
                yield event;
            }
        } };
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret, provider }))
            .rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(capture.requests).toHaveLength(1);
        expect(lore.getBook('Locations')).toBeNull();
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });

    test('manual creation is idempotent, restartable and atomically acknowledges scoped lore without chat text', async () => {
        const input = manualRequest();
        const queued = chats.queueArchitectTask(input);
        expect(chats.queueArchitectTask(input).runId).toBe(queued.runId);
        expect(multihog.getGenerationRun(queued.runId).jobs.map(job => job.kind)).toEqual(['map-architect']);
        close(); open();
        const capture = {};
        await worker(capture).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.status).toBe('finalized');
        expect(run.jobs[0]).toMatchObject({ status: 'succeeded', output: { ok: true, createdMap: true,
            created: [expect.objectContaining({ id: expect.stringMatching(/^LOC:/) })] } });
        expect(capture.requests).toHaveLength(2);
        expect(capture.requests.every(request => request.profile.config.model === 'manual/model')).toBe(true);
        expect(chats.getChat(chat.chatId)).toMatchObject({ revision: chat.revision, messages: [] });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).revision).toBe(0);
    });

    test.each([{ messages: [] }, { map: {} }, { site: '' }, { kind: 'OBJECT' }, { attachTo: { site: SITE } },
        { include: [42] }, { mode: '' }, { requireNew: 'yes' }, { locationKeys: [42] }, { siteId: 'NPC:1' }])('rejects malformed or browser-owned manual intent %j before queueing', patch => {
        expect(() => chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS, ...patch })))
            .toThrow(expect.objectContaining({ code: 'INVALID_AGENT_OPTIONS' }));
    });

    test('manual reuse acknowledges the existing compact ID without provider calls or undo churn', async () => {
        seedExistingMap();
        const queued = chats.queueArchitectTask(manualRequest());
        const capture = {};
        await worker(capture).waitForIdle();
        expect(capture.requests || []).toEqual([]);
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        expect(multihog.getGenerationRun(queued.runId).jobs[0]).toMatchObject({ status: 'succeeded',
            output: { ok: true, existing: true, changed: false, entryId: id } });
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });

    test('new-location intent rejects an existing normalized name before creating a job', () => {
        seedExistingMap();
        expect(() => chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS, site: `  ${SITE.toLowerCase()}  `, requireNew: true })))
            .toThrow(expect.objectContaining({ code: 'MAP_ARCHITECT_LOCATION_EXISTS' }));
        expect(multihog.database.prepare("SELECT count(*) AS n FROM multihog_generation_jobs WHERE kind='map-architect'").get().n).toBe(0);
    });

    test('an existing location action resolves its immutable ID rather than trusting the displayed name', async () => {
        seedExistingMap();
        const id = lore.catalog({ scopeId: chat.chatId })[0].id;
        const queued = chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS, site: 'Wrong cached display name', siteId: id }));
        const capture = {}; await worker(capture).waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).jobs[0]).toMatchObject({ status: 'succeeded',
            output: { entryId: id, siteRoot: SITE, existing: true } });
        expect(capture.requests || []).toEqual([]);
    });

    test('offsite manual creation preserves explicit aliases without revealing the entrance', async () => {
        seedPrefix();
        const queued = chats.queueArchitectTask(manualRequest({ ...TOOL_ARGS, requireNew: true, locationKeys: ['old cistern', 'waterworks'] }));
        const capture = {}; await worker(capture).waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(mapDocument().areas[0].knowledge).toBe('UNREVEALED');
        const entry = Object.values(lore.getBook(`${PREFIX}_Locations`).entries)[0];
        expect(entry.key).toEqual([SITE, 'old cistern', 'waterworks']);
        expect(capture.requests[0].messages.at(-1).content).toContain('Entrance knowledge: UNREVEALED');
    });

    test('manual creation at the committed location marks the entrance visited', async () => {
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'At site', mutationId: 'at-site-chat',
            messages: [{ name: 'Narrator', is_user: false, mes: `Arrived.\n\n(Location: ${SITE}, ${ENTRANCE})` }] });
        seedPrefix();
        const queued = chats.queueArchitectTask(manualRequest());
        await worker().waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(mapDocument().areas[0].knowledge).toBe('VISITED');
    });

    test('a tracker change after queueing rejects manual work before dispatch', async () => {
        const queued = chats.queueArchitectTask(manualRequest());
        commit(MULTIHOG_COMPONENTS.TRACKER, [{ type: 'set', path: 'currentMemo', value: 'New committed context.' }], 'intervening-memo');
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        let sent = false;
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret,
            provider: { async *dispatch() { sent = true; } } })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(sent).toBe(false);
        expect(multihog.getGenerationRun(queued.runId).jobs[0].status).toBe('running');
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
    });

    test('an intervening scope mutation cannot be absorbed into a new completion base', async () => {
        chats.queueArchitectTask(manualRequest());
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        const scripted = scriptedArchitectProvider();
        let edited = false;
        const provider = { async *dispatch(input) {
            for await (const event of scripted.dispatch(input)) {
                if (!edited && input.purpose === 'map-architect:placement') {
                    edited = true;
                    lore.replaceBook('Concurrent notes', { entries: {} }, { scopeId: chat.chatId });
                }
                yield event;
            }
        } };
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret, provider }))
            .rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(lore.getBook('Locations')).toBeNull();
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(multihog.getGenerationRun(job.runId).jobs[0].status).toBe('running');
    });

    test('failure immediately before acknowledgement rolls back the map, history and job together', async () => {
        chats.queueArchitectTask(manualRequest());
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        const scripted = scriptedArchitectProvider();
        const provider = { async *dispatch(input) {
            for await (const event of scripted.dispatch(input)) {
                if (input.purpose === 'map-architect:placement' && event.type === 'done') {
                    multihog.testHooks.beforeCommit = () => { throw new Error('Injected commit failure'); };
                }
                yield event;
            }
        } };
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret, provider }))
            .rejects.toMatchObject({ code: 'MAP_ARCHITECT_EXECUTION_FAILED' });
        delete multihog.testHooks.beforeCommit;
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(multihog.getGenerationRun(job.runId).jobs[0].status).toBe('running');
        const result = await executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret,
            provider: scriptedArchitectProvider() });
        expect(result.status).toBe('finalized');
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
    });

    test('manual creation cannot change a Locations book shared by another scope', async () => {
        lore.replaceBook('Locations', { entries: { 0: { uid: 0, key: [SITE], comment: SITE,
            content: '[CORE]\nAn unmapped cistern.\n[/CORE]', extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
        const book = multihog.database.prepare("SELECT id FROM lorebooks WHERE name = 'Locations'").get();
        multihog.database.prepare('INSERT INTO scope_books(scope_id, lorebook_id, created_at) VALUES (?, ?, ?)')
            .run('other-campaign', book.id, Date.now());
        const before = lore.getBook('Locations');
        chats.queueArchitectTask(manualRequest());
        const job = multihog.claimNextJob({ kinds: ['map-architect'] });
        const { executeManualArchitectJob } = await import('../src/multihog/map-architect-executor.js');
        await expect(executeManualArchitectJob({ repository: multihog, chats, lore, job, directories, readSecret,
            provider: scriptedArchitectProvider() })).rejects.toMatchObject({ code: 'JOB_LORE_SCOPE_CONFLICT' });
        expect(lore.getBook('Locations')).toEqual(before);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
        expect(multihog.getGenerationRun(job.runId).jobs[0].status).toBe('running');
    });

    test('creates a scoped map without a campaign prefix in the actual Narrator tool loop', async () => {
        const queued = queue();
        await worker().waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator').status).toBe('succeeded');
        expect(lore.listScopeBooks(chat.chatId)).toEqual(['Locations']);
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual(expect.arrayContaining([
            expect.objectContaining({ category: 'LOC', label: SITE }),
        ]));
    });

    test('missing public description never falls back to private map-generation guidance', async () => {
        const queued = queue();
        const capture = {};
        const scripted = scriptedArchitectProvider(capture);
        const provider = { async *dispatch(request) {
            for await (const event of scripted.dispatch(request)) {
                if (event.type === 'tool_call') {
                    const args = JSON.parse(event.arguments); delete args.brief_description;
                    args.prompt = 'PRIVATE SECRET: the cellar belongs to the hidden cult.';
                    yield { ...event, arguments: JSON.stringify(args) };
                } else yield event;
            }
        } };
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider }).waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator').status).toBe('succeeded');
        const toolResponse = capture.requests.find(request => request.messages.some(message => message.role === 'tool'));
        expect(toolResponse.messages.at(-1).content).toContain('brief_description are required');
        expect(toolResponse.messages.at(-1).content).not.toContain('PRIVATE SECRET');
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(capture.requests.some(request => blob(request).includes('CREATE ONE PRIVATE TOPOLOGY'))).toBe(false);
    });

    test('returns a private error and writes no lore when location mapping is off', async () => {
        seedPrefix();
        commit(MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, [{
            type: 'set', path: 'syspromptModules', value: { [LOCATION_MAPPING_SECTION_TAG]: false },
        }], 'mapping-off');
        const capture = {};
        const queued = queue();
        await worker(capture).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.jobs.find(job => job.kind === 'narrator')).toMatchObject({ status: 'succeeded' });
        expect(lore.getBook(`${PREFIX}_Locations`)).toBeNull();
        expect(capture.requests.some(request => blob(request).includes('CREATE ONE PRIVATE TOPOLOGY'))).toBe(false);
        const tool = capture.requests.find(request => request.messages?.some(message => message.role === 'tool'));
        expect(String(tool.messages.at(-1).content)).toContain('MAP_ARCHITECT_ERROR');
        expect(String(tool.messages.at(-1).content)).toContain('Persistent Maps is disabled');
    });

    test('occupancy dispatch uses the Narrator profile and creates a Locations map', async () => {
        seedPrefix();
        const capture = {};
        const queued = queue();
        await worker(capture).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.jobs.find(job => job.kind === 'narrator')).toMatchObject({ status: 'succeeded' });
        const topology = capture.requests.find(request => blob(request).includes('CREATE ONE PRIVATE TOPOLOGY'));
        const assets = capture.requests.find(request => blob(request).includes('POPULATE ONE LOCKED PRIVATE MAP'));
        expect(topology.profile.config.model).toBe('test/model');
        expect(topology.profile.config.stream).toBe(false);
        expect(assets.profile.config.stream).toBe(false);
        expect(JSON.stringify(topology.messages)).not.toContain(SECRET);
        const document = mapDocument();
        expect(document.site).toBe(SITE);
        expect(document.areas).toHaveLength(4);
        expect(document.areas[0].name).toBe(ENTRANCE);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('Cormac steps onto the damp landing.');
        const tool = capture.requests.find(request => request.messages?.some(message => message.role === 'tool'));
        expect(String(tool.messages.at(-1).content)).toContain('MAP_ARCHITECT_RESULT');
        expect(capture.requests[0].tools.some(item => item.function?.name === 'CreateAreaMap')).toBe(true);
        const activity = publicGenerationRun(run).activity.filter(item => item.source === 'map-architect');
        expect(activity.map(item => item.stage)).toEqual(['tool-start', 'topology', 'placement', 'save', 'tool-finished']);
        expect(JSON.stringify(activity)).not.toContain(TOOL_ARGS.prompt);
    });

    test('reuses an existing mapped site without overwriting it', async () => {
        seedExistingMap();
        const capture = {};
        const queued = queue();
        await worker(capture).waitForIdle();
        expect(capture.requests.some(request => blob(request).includes('CREATE ONE PRIVATE TOPOLOGY'))).toBe(false);
        const document = mapDocument();
        expect(document.areas[0].geometry[0]).toBe('A damp stair landing above black water.');
        const tool = capture.requests.find(request => request.messages?.some(message => message.role === 'tool'));
        expect(String(tool.messages.at(-1).content)).toContain('already attached');
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator'))
            .toMatchObject({ status: 'succeeded' });
    });

    test.each([
        { stage: 'topology', finishReason: 'length' },
        { stage: 'topology', finishReason: null },
        { stage: 'placement', finishReason: 'max_tokens' },
        { stage: 'placement', finishReason: null },
    ])('never saves parseable but unfinished $stage output ($finishReason)', async ({ stage, finishReason }) => {
        const capture = {};
        const scripted = scriptedArchitectProvider(capture);
        const provider = { async *dispatch(request) {
            for await (const event of scripted.dispatch(request)) {
                if (request.purpose === `map-architect:${stage}` && event.type === 'done') {
                    if (finishReason) yield { ...event, finishReason };
                } else yield event;
            }
        } };
        const queued = queue();
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider }).waitForIdle();
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator').status).toBe('succeeded');
        const response = capture.requests.find(request => request.messages.some(message => message.role === 'tool'));
        expect(response.messages.at(-1).content).toContain('MAP_ARCHITECT_ERROR');
        expect(capture.requests.filter(request => request.purpose === `map-architect:${stage}`)).toHaveLength(1);
        if (stage === 'topology') expect(capture.requests.some(request => request.purpose === 'map-architect:placement')).toBe(false);
    });

    test('still pauses unknown tools for the browser', async () => {
        const capture = {};
        const queued = queue();
        const workerWithUnknown = new GenerationCoordinator(multihog, {
            chats, lore, directories, readSecret,
            provider: {
                async *dispatch(request) {
                    capture.requests = capture.requests || [];
                    capture.requests.push(request);
                    if (capture.requests.length === 1) {
                        yield { type: 'tool_call', id: 'dice-1', name: 'browser_tool', arguments: '{}' };
                        yield { type: 'done', finishReason: 'stop' };
                        return;
                    }
                    yield { type: 'delta', text: 'Rolled a 17.' };
                    yield { type: 'done', finishReason: 'stop' };
                },
            },
        });
        await workerWithUnknown.waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('awaiting_client_tool');
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator'))
            .toMatchObject({ payload: { clientToolCall: { name: 'browser_tool' } } });
    });

    test('the native tool loop absorbs a scoped peer into a newly generated settlement', async () => {
        lore.replaceBook('Older sites', { entries: { 0: { uid: 0, comment: SITE, key: [SITE],
            content: `[CORE]\nThe cistern.\n[/CORE]\n[MAP]\n${JSON.stringify(TOPOLOGY)}\n[/MAP]`,
            extensions: { rpgCategory: 'LOC' } } } }, { scopeId: chat.chatId });
        const peerId = lore.catalog({ scopeId: chat.chatId })[0].id;
        const queued = queue();
        const requests = [];
        let called = false;
        const provider = { async *dispatch(request) {
            requests.push(request);
            if (request.purpose === 'map-architect:topology') {
                yield { type: 'delta', text: JSON.stringify({ ...TOPOLOGY, site: 'Riverton', kind: 'SETTLEMENT' }) };
            } else if (request.purpose === 'map-architect:placement') {
                yield { type: 'delta', text: JSON.stringify({ assets: [{ id: 'cistern', name: SITE, kind: 'SUBDUNGEON',
                    location: 'outer-hall', state: 'ACTIVE', knowledge: 'UNREVEALED', origin: 'INITIAL_MAP', detail: 'The old cistern.' }] }) };
            } else if (!called) {
                called = true;
                yield { type: 'tool_call', id: 'settlement-map', name: 'CreateAreaMap',
                    arguments: JSON.stringify({ ...TOOL_ARGS, site: 'Riverton', kind: 'SETTLEMENT', include: [SITE] }) };
            } else yield { type: 'delta', text: 'Riverton surrounds the cistern.' };
            yield { type: 'done', finishReason: 'stop' };
        } };
        await new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider }).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.jobs.find(job => job.kind === 'narrator').status).toBe('succeeded');
        const toolResponse = requests.find(request => request.messages.some(message => message.role === 'tool'));
        expect(toolResponse.messages.at(-1).content).toContain('MAP_ARCHITECT_RESULT');
        expect(requests.find(request => request.purpose === 'map-architect:placement').messages.at(-1).content)
            .toContain('INCLUDED EXISTING PEERS (LOCKED)');
        expect(lore.readEntries([peerId])[0]).toMatchObject({
            path: `Riverton :: Outer Hall :: ${SITE}`,
            entry: { comment: SITE },
        });
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(2);
        expect(multihog.getStatus().pendingNarratorEffectBytes).toBe(0);
    });

    test('Stop cancels a nested Architect request without saving a partial map or a tool error', async () => {
        const queued = queue();
        let notify;
        const started = new Promise(resolve => { notify = resolve; });
        const provider = { async *dispatch(request) {
            if (request.purpose === 'narrator') {
                yield { type: 'tool_call', id: 'cancel-map', name: 'CreateAreaMap', arguments: JSON.stringify(TOOL_ARGS) };
                return;
            }
            notify(request);
            await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
            yield { type: 'delta', text: '{"partial":true}' };
        } };
        const coordinator = new GenerationCoordinator(multihog, { chats, lore, directories, readSecret, provider });
        const idle = coordinator.waitForIdle();
        const nested = await started;
        expect(nested.purpose).toBe('map-architect:topology');
        expect(nested.signal.aborted).toBe(false);
        coordinator.abortGeneration(queued.runId);
        await idle;
        expect(nested.signal.aborted).toBe(true);
        expect(multihog.getGenerationRun(queued.runId).status).toBe('aborted');
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(multihog.getStatus().narratorToolRows).toBe(0);
        expect(chats.getChat(chat.chatId).drafts).toEqual([]);
    });
});
