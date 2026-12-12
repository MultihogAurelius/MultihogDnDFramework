import { changeLoreHistory } from './lore-history-intent.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { upgradeEmbeddedMaps } from '../src/lorebooks/map-store.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executeWorldProgressionJob } from '../src/multihog/world-progression-executor.js';
import { formatSkeletonSource } from '../src/multihog/world-skeleton.js';
import { parseSkeletonOutput } from '../src/multihog/world-skeleton-parser.js';

describe('atomic scoped Skeleton generation', () => {
    let directories, app, chats, lore, state, chat, profile, seed;
    const book = 'Renamed mixed book', output = '## FACTIONS\n### Brass Court\nTrade governors.\n## LOCATIONS\n### Glassward\nVolcanic district.\n## CONFLICTS\n### Toll dispute\nTariffs strain regional trade.\n## NPCS\n### Captain\nNot a macro premise.';
    function open() { app = new AppStateRepository(directories.root); lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(directories.root); }
    function close() { state?.close(); chats?.close(); lore?.close(); app?.close(); }
    function field(key, value) {
        if (['worldProgressionSkeletonUseExisting', 'worldProgressionSkeletonUseLorebooks', 'worldProgressionSkeletonLorebookOnly', 'worldProgressionSkeletonLorebookFilter'].includes(key)) {
            const view = state.inspectSkeletonSources({ chatId: chat.chatId });
            const policy = { worldProgressionSkeletonUseExisting: 'useExisting', worldProgressionSkeletonUseLorebooks: 'useLorebooks', worldProgressionSkeletonLorebookOnly: 'lorebookOnly' };
            return state.commitSkeletonSources({ chatId: chat.chatId, scopeId: view.scopeId, mapRevision: view.mapRevision,
                configRevision: view.configRevision, inspectionToken: view.token, mutationId: crypto.randomUUID(),
                operations: [key === 'worldProgressionSkeletonLorebookFilter' ? { type: 'select', bookIds: value }
                    : { type: 'policy', key: policy[key], value }] });
        }
        const map = state.getComponent('campaign', chat.chatId, 'map');
        state.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'map', expectedRevision: map.revision,
            mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: key, value }] });
    }
    function request(options = { mode: 'skeleton', append: false }) { return { chatId: chat.chatId, expectedRevision: chat.revision,
        loadToken: chat.loadToken, profileId: profile.id, expectedProfileRevision: profile.revision, mutationId: 'seeds', options }; }
    function provider(before = () => {}, text = output) { return { async *dispatch(input) {
        before(input); yield { type: 'delta', text }; yield { type: 'done', finishReason: 'stop' };
    } }; }
    function args(job, implementation = provider()) { return { repository: state, chats, lore, directories, job,
        provider: implementation, readSecret: () => 'fixture-secret' }; }
    const seeds = () => lore.catalog({ scopeId: chat.chatId }).filter(row => row.isSkeleton);
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'world-skeleton-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const dir of Object.values(directories)) fs.mkdirSync(dir, { recursive: true });
        open(); chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Seeds', mutationId: 'create', messages: [] });
        profile = state.saveGenerationProfile({ name: 'World', provider: 'openai', config: { model: 'seed-model' }, secretRefs: {}, expectedRevision: 0, mutationId: 'profile' });
        lore.replaceBook(book, { customBook: 'keep', entries: {
            0: { comment: 'LOCATION: Old seed', content: '[Day 0 Baseline]\nOld macro premise.', extensions: { rpgSkeleton: true, rpgCategory: 'LOC' } },
            1: { comment: 'Ordinary canon', content: 'Harbor council.', custom: 42, key: ['harbor'], extensions: { rpgCategory: 'FAC' } },
            2: { comment: 'Secret Fortress', content: `Gatehouse.\n\n[MAP]\n${JSON.stringify({ version: 3, site: 'Secret Fortress', kind: 'DUNGEON',
                areas: [{ id: 'gate', name: 'PRIVATE_GEOMETRY', knowledge: 'UNREVEALED', geometry: ['PRIVATE_GEOMETRY room.'], connections: [] }], assets: [] })}\n[/MAP]`, extensions: { rpgCategory: 'LOC' } },
        } }, { scopeId: chat.chatId });
        upgradeEmbeddedMaps(lore.database);
        seed = seeds()[0].id;
        field('worldProgressionSkeletonAtmosphereSummary', 'Broad canal society.');
        const scope = lore.getScopeState(chat.chatId);
        lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: scope.revision, mutationId: 'pins', state: {
            ...scope.value, pinnedRouterKeys: [seed], activeRouterKeys: [seed], keywordActivatedKeys: [seed] } });
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });

    test('replacement survives restart and only removes metadata-tagged seeds, retaining mixed-book canon, scope and undo', async () => {
        const beforeChat = chats.getChat(chat.chatId), map = state.getComponent('campaign', chat.chatId, 'map');
        const oldBook = lore.getBook(book), oldScope = lore.getScopeState(chat.chatId);
        const queued = chats.queueWorldTask(request()); expect(chats.queueWorldTask(request()).runId).toBe(queued.runId);
        close(); open(); let sent;
        await new GenerationCoordinator(state, { chats, lore, directories, provider: provider(input => { sent = input; }), readSecret: () => '' }).waitForIdle();
        expect(sent.purpose).toBe('world-skeleton');
        expect(sent.messages[0].content).toContain('MACRO-ONLY SKELETON CONTRACT');
        const run = state.getGenerationRun(queued.runId); expect(run.status).toBe('finalized');
        expect(run.jobs[0].output).toMatchObject({ ok: true, mode: 'skeleton', count: 3, removedIds: [seed], book });
        expect(seeds()).toHaveLength(3); expect(seeds().map(row => row.id)).not.toContain(seed);
        for (const row of lore.readEntries(seeds().map(row => row.id))) expect(row.entry).toMatchObject({ disable: true, key: [], extensions: { rpgSkeleton: true } });
        const canon = Object.values(lore.getBook(book).entries).find(entry => entry.comment === 'Ordinary canon');
        expect(canon).toMatchObject({ custom: 42, key: ['harbor'] });
        const fortressId = lore.catalog({ scopeId: chat.chatId }).find(row => row.label === 'Secret Fortress').id;
        expect(JSON.stringify(lore.getMap(fortressId).document)).toContain('PRIVATE_GEOMETRY');
        expect(lore.getBook(book).customBook).toBe('keep'); expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([]);
        expect(chats.getChat(chat.chatId)).toEqual(beforeChat); expect(state.getComponent('campaign', chat.chatId, 'map')).toEqual(map);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1); expect(lore.verifySearchIndex()).toBe(true);
        changeLoreHistory(lore, 'undo', chat.chatId); expect(lore.getBook(book).entries).toEqual(oldBook.entries);
        expect(lore.getScopeState(chat.chatId).value).toEqual(oldScope.value);
        changeLoreHistory(lore, 'redo', chat.chatId); expect(seeds()).toHaveLength(3); expect(lore.verifySearchIndex()).toBe(true);
    });
    test('append retains compact seed IDs and optionally reads existing descriptions without global activation', async () => {
        field('worldProgressionSkeletonUseExisting', true);
        chats.queueWorldTask(request({ mode: 'skeleton', append: true })); const job = state.claimNextJob({ kinds: ['world-progression'] }); let sent;
        await executeWorldProgressionJob(args(job, provider(input => { sent = input; })));
        expect(sent.messages[1].content).toContain('Old macro premise'); expect(seeds()).toHaveLength(4);
        expect(seeds().map(row => row.id)).toContain(seed); expect(lore.getScopeState(chat.chatId).value.pinnedRouterKeys).toEqual([seed]);
    });
    test('a first Skeleton creates its scoped book atomically without adopting an ordinary book with the preferred title', async () => {
        lore.deleteBook(book);
        lore.replaceBook('Campaign_Skeleton', { entries: { 0: { comment: 'Foreign canon', content: 'Keep untouched.' } } }, { scopeId: 'another-scope' });
        const foreign = lore.getBook('Campaign_Skeleton');
        const queued = chats.queueWorldTask(request()), job = state.claimNextJob({ kinds: ['world-progression'] });
        await executeWorldProgressionJob(args(job));
        expect(state.getGenerationRun(queued.runId).jobs[0].output.book).toBe(`Campaign_Skeleton (${chat.chatId})`);
        expect(seeds()).toHaveLength(3); expect(lore.getBook('Campaign_Skeleton')).toEqual(foreign);
        expect(lore.listScopeBooks(chat.chatId)).toEqual([`Campaign_Skeleton (${chat.chatId})`]);
        changeLoreHistory(lore, 'undo', chat.chatId); expect(seeds()).toEqual([]); expect(lore.listScopeBooks(chat.chatId)).toEqual([]);
        changeLoreHistory(lore, 'redo', chat.chatId); expect(seeds()).toHaveLength(3);
    });
    test.each(['map', 'book', 'association'])('rejects inspected %s drift during provider dispatch without deleting seeds', async kind => {
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] });
        await expect(executeWorldProgressionJob(args(job, provider(() => {
            if (kind === 'map') field('worldProgressionSkeletonAtmosphereSummary', 'Hand edit.');
            else if (kind === 'association') lore.replaceBook('Extra', { entries: {} }, { scopeId: chat.chatId });
            else { const b = lore.getBook(book); b.entries[1].content += ' Revised canon.'; lore.replaceBook(book, b); }
        })))).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(seeds()).toHaveLength(1); expect(lore.listHistory(chat.chatId)).toEqual([]);
    });
    test('source formatter retains selected canon, excludes seeds/private maps, and states the no-extrapolation contract', () => {
        const rows = lore.readEntries(lore.catalog({ scopeId: chat.chatId }).map(row => row.id));
        const text = formatSkeletonSource(rows, { lorebookOnly: true });
        expect(text).toContain(`### LOREBOOK: ${book}`); expect(text).toContain('Harbor council');
        expect(text).not.toMatch(/Old macro premise|PRIVATE_GEOMETRY/);
        expect(text).toContain('Do not invent, infer, or extrapolate'); expect(text).toContain('Ignore the requested category counts');
        expect(text).toContain('Named individuals remain source constraints');
    });
    test('lorebook-only prompts include full scoped canon and exclude seed recursion and private map bodies', async () => {
        field('worldProgressionSkeletonUseLorebooks', true); field('worldProgressionSkeletonLorebookOnly', true);
        field('worldProgressionSkeletonLorebookFilter', state.inspectSkeletonSources({ chatId: chat.chatId }).books.map(book => book.id)); field('worldProgressionSkeletonAtmosphereSummary', '');
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] }); let sent;
        await executeWorldProgressionJob(args(job, provider(input => { sent = input; })));
        expect(sent.messages[0].content).toContain('LOREBOOK-ONLY MODE'); expect(sent.messages[1].content).toContain('Harbor council');
        expect(sent.messages[1].content).not.toMatch(/Old macro premise|PRIVATE_GEOMETRY/);
    });
    test('saved source-book IDs survive a mutable label change before queueing', async () => {
        const id = state.inspectSkeletonSources({ chatId: chat.chatId }).books[0].id;
        field('worldProgressionSkeletonUseLorebooks', true); field('worldProgressionSkeletonLorebookFilter', [id]);
        state.database.prepare('UPDATE lorebooks SET name = ?, revision = revision + 1 WHERE id = ?').run('New source title', id);
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] }); let sent;
        await executeWorldProgressionJob(args(job, provider(input => { sent = input; })));
        expect(sent.messages[1].content).toContain('### LOREBOOK: New source title'); expect(sent.messages[1].content).toContain('Harbor council');
    });
    test.each(['map', 'book', 'scope', 'association'])('rejects queued %s drift before dispatch', async kind => {
        chats.queueWorldTask(request());
        if (kind === 'map') field('worldProgressionSkeletonAtmosphereSummary', 'Hand edit');
        else if (kind === 'book') { const b = lore.getBook(book); b.entries[0].content += ' changed'; lore.replaceBook(book, b); }
        else if (kind === 'association') lore.replaceBook('Extra', { entries: {} }, { scopeId: chat.chatId });
        else { const scope = lore.getScopeState(chat.chatId); lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: scope.revision,
            mutationId: 'scope-edit', state: { ...scope.value, pinnedRouterKeys: [] } }); }
        const job = state.claimNextJob({ kinds: ['world-progression'] }); let sent = false;
        await expect(executeWorldProgressionJob(args(job, provider(() => { sent = true; })))).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(sent).toBe(false); expect(seeds()).toHaveLength(1);
    });
    test.each(['before', 'during'])('rejects shared seed books %s dispatch', async phase => {
        const share = () => { state.database.prepare('INSERT INTO scope_books(scope_id,lorebook_id,created_at) SELECT ?,id,? FROM lorebooks WHERE name=?')
            .run('foreign', Date.now(), book); };
        chats.queueWorldTask(request()); if (phase === 'before') share();
        const job = state.claimNextJob({ kinds: ['world-progression'] });
        await expect(executeWorldProgressionJob(args(job, provider(() => { if (phase === 'during') share(); })))).rejects.toBeDefined();
        expect(seeds()).toHaveLength(1); expect(lore.listHistory(chat.chatId)).toEqual([]);
    });
    test('commit failure rolls back deletions, new IDs, activations, history and acknowledgement, then retries once', async () => {
        const queued = chats.queueWorldTask(request()), job = state.claimNextJob({ kinds: ['world-progression'] });
        const before = lore.getBook(book), scope = lore.getScopeState(chat.chatId);
        state.testHooks.beforeCommit = () => { throw Error('Injected seed fault'); };
        await expect(executeWorldProgressionJob(args(job))).rejects.toThrow('Injected seed fault'); delete state.testHooks.beforeCommit;
        expect(lore.getBook(book)).toEqual(before); expect(lore.getScopeState(chat.chatId)).toEqual(scope); expect(lore.listHistory(chat.chatId)).toEqual([]);
        await executeWorldProgressionJob(args(job)); expect(seeds()).toHaveLength(3); expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(state.getGenerationRun(queued.runId).jobs[0].status).toBe('succeeded');
    });
    test.each([{ mode: 'skeleton', append: 'true' }, { mode: 'skeleton', source: 'browser' }, { mode: 'skeleton', ids: [] },
        { mode: 'skeleton', instruction: 'custom' }, { mode: 'skeleton', count: 3 }, { mode: 'report', append: true }])('rejects forged intent %#', options => {
        expect(() => chats.queueWorldTask(request(options))).toThrow(expect.objectContaining({ code: 'INVALID_AGENT_OPTIONS' }));
    });
    test.each(['protected', 'missing-source', 'foreign-source', 'empty-output', 'bad-count'])('fails closed for %s', async kind => {
        if (kind === 'protected') { const b = lore.getBook(book); b.entries[0].content += '\n[CORE]identity[/CORE]'; lore.replaceBook(book, b); }
        if (kind === 'missing-source') field('worldProgressionSkeletonAtmosphereSummary', '');
        if (kind === 'foreign-source') {
            field('worldProgressionSkeletonUseLorebooks', true);
            const value = state.getComponent('campaign', chat.chatId, 'map').value;
            value.worldProgressionSkeletonLorebookFilter = [999999]; const payload = JSON.stringify(value);
            state.database.prepare(`UPDATE multihog_components SET payload = ?, checksum = ? WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'map'`)
                .run(payload, crypto.createHash('sha256').update(payload).digest('hex'), chat.chatId);
        }
        if (kind === 'bad-count') field('worldProgressionSkeletonFactions', 129);
        chats.queueWorldTask(request()); const job = state.claimNextJob({ kinds: ['world-progression'] });
        await expect(executeWorldProgressionJob(args(job, provider(() => {}, kind === 'empty-output' ? 'No headings.' : output)))).rejects.toBeDefined();
        expect(seeds()).toHaveLength(1); expect(lore.listHistory(chat.chatId)).toEqual([]);
    });
    test('missing source fails once and allows manual creation and fresh generation', async () => {
        field('worldProgressionSkeletonAtmosphereSummary', '');
        const queued = chats.queueWorldTask(request());
        let providerCalls = 0;
        const coordinator = new GenerationCoordinator(state, {
            chats, lore, directories, provider: provider(() => providerCalls++), readSecret: () => '',
        });
        await coordinator.waitForIdle();
        const run = state.getGenerationRun(queued.runId);
        expect(run).toMatchObject({ status: 'failed', error: { code: 'WORLD_SKELETON_SOURCE_REQUIRED' } });
        expect(run.jobs[0]).toMatchObject({ status: 'cancelled', attempts: 1, error: { code: 'WORLD_SKELETON_SOURCE_REQUIRED' } });
        expect(providerCalls).toBe(0);
        expect(seeds().map(row => row.id)).toEqual([seed]);
        const target = state.inspectSkeletonCreation({ chatId: chat.chatId }, lore);
        expect(state.commitSkeletonCreation({ chatId: chat.chatId, revision: target.revision,
            mutationId: 'manual-after-failed-generation', category: 'FAC', label: 'Canal Wardens', content: 'They keep the locks.' }, lore).ok).toBe(true);
        field('worldProgressionSkeletonAtmosphereSummary', 'A city linked by canals.');
        const next = chats.queueWorldTask({ ...request(), mutationId: 'fresh-skeleton-after-source' });
        await coordinator.waitForIdle();
        expect(state.getGenerationRun(next.runId).status).toBe('finalized');
        expect(providerCalls).toBe(1);
    });

    test('parser supports headings/bold names and content labels without turning named-individual sections into seeds', () => {
        expect(parseSkeletonOutput(output).map(row => row.category)).toEqual(['FAC', 'LOC', 'EVENT']);
        expect(parseSkeletonOutput('## CONFLICTS\n**River toll**: Trade pressure.\nParties involved: Councils and guilds.')[0])
            .toMatchObject({ label: 'River toll', content: 'Trade pressure. Parties involved: Councils and guilds.' });
    });
});
