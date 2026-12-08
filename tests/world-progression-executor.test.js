import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { stateAuthorityForKey } from '../public/scripts/multihog/schema-registry.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executeWorldProgressionJob } from '../src/multihog/world-progression-executor.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('World Progression inspected completion', () => {
    let directories, app, chats, lore, state, chat, queued, job, oldReportId;
    const bookName = 'Reports can be renamed';
    function field(key, value) {
        const component = stateAuthorityForKey(key);
        const scope = component === 'global-config' ? 'global' : 'campaign';
        const scopeId = scope === 'global' ? 'current' : chat.chatId;
        state.commitComponent({ scope, scopeId, component, expectedRevision: state.getComponent(scope, scopeId, component).revision,
            mutationId: crypto.randomUUID(), operations: [{ type: 'set', path: key, value }] });
    }
    function provider(before = () => {}, text = '## Old Ward\nThe harbor credit market tightens.') {
        return { async *dispatch(request) { before(request); yield { type: 'delta', text }; yield { type: 'done', finishReason: 'stop' }; } };
    }
    const execute = implementation => executeWorldProgressionJob({ repository: state, chats, lore, job,
        provider: implementation, directories, readSecret: () => 'fixture-secret' });
    const reports = () => lore.catalog({ scopeId: chat.chatId }).filter(row => row.isWorldReport);
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'world-progression-job-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        state = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'World test', mutationId: 'create', messages: [] });
        field('worldProgressionEnabled', true);
        field('worldProgressionIntervalHours', 12);
        field('worldProgressionLookback', 0);
        field('worldProgressionKeepActive', 2);
        field('worldProgressionSystemPrompt', 'Queued world policy for {periodLabel}.');
        field('currentMemo', '[TIME]\nCurrent Time: 06:00 AM, Day 2\n[/TIME]');
        field('worldProgressionLastFiredPeriodLabel', '06:00 AM, Day 1');
        field('worldProgressionSkeletonAtmosphereSummary', 'Original seed source');
        lore.replaceBook(bookName, { entries: {
            0: { comment: 'Day 1', content: 'Tagged prior report.', extensions: { rpgCategory: 'EVENT', rpgWorldProgression: {} } },
            1: { comment: 'Cosmology', content: 'Ordinary WORLD body must not become report history.', extensions: { rpgCategory: 'WORLD' } },
            2: { comment: 'Hidden seed', content: 'Seed body must not become report history.', extensions: { rpgCategory: 'WORLD', rpgSkeleton: true } },
            3: { comment: 'Old Ward', content: 'A canal-side ward.\n[MAP]private coordinates[/MAP]', extensions: { rpgCategory: 'LOC' } },
        } }, { scopeId: chat.chatId });
        oldReportId = reports()[0].id;
        const profile = state.saveGenerationProfile({ name: 'Frozen World', provider: 'openai', config: { model: 'world-model' },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'queue', profileId: profile.id, userMessage: { is_user: true, mes: 'Ask about the harbor.' } });
        const pre = state.claimNextJob(); state.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
        new GenerationCoordinator(state).runOnce();
        const narrator = state.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'narrator', payload: { is_user: false, mes: 'RECENT NARRATIVE MUST BE ABSENT AT ZERO LOOKBACK.' } });
        state.database.prepare("UPDATE multihog_generation_jobs SET status = 'succeeded' WHERE run_id = ? AND kind <> 'world-progression'").run(queued.runId);
        job = state.claimNextJob({ kinds: ['world-progression'] });
    });
    afterEach(() => { state?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(directories.root, { recursive: true, force: true }); });

    test('uses frozen policy, only tagged history, zero narrative lookback and one atomic report acknowledgement', async () => {
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const chatBefore = chats.getChat(chat.chatId);
        let request;
        await execute(provider(input => { request = input; }));
        expect(request.messages[0].content).toContain('Queued world policy');
        expect(request.profile.config.model).toBe('world-model');
        const prompt = request.messages[1].content;
        expect(prompt).toContain('Tagged prior report.');
        expect(prompt).not.toContain('Ordinary WORLD body');
        expect(prompt).not.toContain('Seed body');
        expect(prompt).not.toContain('private coordinates');
        expect(prompt).not.toContain('RECENT NARRATIVE MUST');
        expect(reports()).toHaveLength(2);
        expect(reports().every(row => row.book === bookName)).toBe(true);
        const scope = lore.getScopeState(chat.chatId);
        expect(scope.value.activeWorldKeys).toEqual([oldReportId, reports()[1].id]);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').revision).toBe(scheduler.revision + 1);
        expect(state.getGenerationRun(queued.runId).jobs.find(row => row.id === job.id).status).toBe('succeeded');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(chats.getChat(chat.chatId)).toEqual(chatBefore);
    });
    test('a future explicit due time suppresses an otherwise due automatic report without rewriting Last Generated', async () => {
        field('worldProgressionNextDueAtMinutes', 10000);
        const before = state.getComponent('campaign', chat.chatId, 'scheduler'), sent = [];
        await execute(provider(request => sent.push(request)));
        expect(sent).toEqual([]); expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(before);
        expect(state.getGenerationRun(queued.runId).jobs.find(row => row.id === job.id).output.skipped).toBe('not_due');
    });
    test.each([0, 15])('an early due time %s fires without a fake negative baseline and clears only on acknowledged completion', async due => {
        field('worldProgressionLastFiredPeriodLabel', ''); field('worldProgressionLastFiredAtMinutes', -1);
        field('currentMemo', '[TIME]\nCurrent Time: 12:30 AM, Day 1\n[/TIME]'); field('worldProgressionNextDueAtMinutes', due);
        let sent = false; await execute(provider(() => { sent = true; }));
        const clock = state.getComponent('campaign', chat.chatId, 'scheduler').value;
        expect(sent).toBe(true); expect(clock.worldProgressionNextDueAtMinutes).toBe(-1);
        expect(clock.worldProgressionLastFiredAtMinutes).toBe(30); expect(clock.worldProgressionLastFiredPeriodLabel).not.toBe('');
    });
    test('provider failure does not consume the next-due promise or replace the factual report watermark', async () => {
        field('worldProgressionNextDueAtMinutes', 0);
        const before = state.getComponent('campaign', chat.chatId, 'scheduler');
        await expect(execute({ async *dispatch() { throw new Error('injected provider failure'); } })).rejects.toBeDefined();
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(before);
    });
    test('invalid next-due values fail the component transaction without changing the clock', () => {
        const before = state.getComponent('campaign', chat.chatId, 'scheduler');
        for (const value of [-2, 1.5, '30', null]) expect(() => field('worldProgressionNextDueAtMinutes', value))
            .toThrow(expect.objectContaining({ code: 'INVALID_SCHEDULE_OVERRIDE' }));
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(before);
    });
    test('an acknowledged due override and its retry receipt survive verified-base corruption recovery without altering history', async () => {
        await maintainRecoveryBases(chats);
        const clock = state.getComponent('campaign', chat.chatId, 'scheduler');
        const input = { scope: 'campaign', scopeId: chat.chatId, component: 'scheduler', expectedRevision: clock.revision,
            mutationId: 'recover-due', operations: [{ type: 'set', path: 'worldProgressionNextDueAtMinutes', value: 30 }] };
        const result = state.commitComponent(input);
        state.close(); chats.close(); lore.close(); app.close(); fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable clock database');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(directories.root); lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false }); state = new MultihogRepository(directories.root);
        expect(state.commitComponent(input)).toEqual({ ...result, idempotent: true });
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value).toMatchObject({ worldProgressionNextDueAtMinutes: 30,
            worldProgressionLastFiredPeriodLabel: clock.value.worldProgressionLastFiredPeriodLabel });
        expect(state.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test.each(['baseline', 'report'])('uses its owning scheduler clock policy for an automatic %s', async mode => {
        field('use24hTime', true); field('currentMemo', '[TIME]\nCurrent Time: 02:30 PM, Day 2\n[/TIME]');
        if (mode === 'baseline') field('worldProgressionLastFiredPeriodLabel', '');
        let called = false;
        await execute(provider(input => { called = true; expect(input.messages[0].content).toContain('Day 2, 14:30'); }));
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value.worldProgressionLastFiredPeriodLabel).toBe('Day 2, 14:30');
        expect(called).toBe(mode === 'report');
    });

    test('report recategorization cannot reorder history or select an older active report', async () => {
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'another-report', operations: [{ op: 'create', book: bookName,
            category: 'EVENT', label: 'Day 1 afternoon', content: 'Second chronological report.',
            extensions: { rpgWorldProgression: {} } }] });
        const changed = lore.getBook(bookName); changed.entries[0].extensions.rpgCategory = 'WORLD';
        lore.replaceBook(bookName, changed, { expectedRevision: lore.getBookRevision(bookName) });
        const second = reports().find(row => row.label === 'Day 1 afternoon').id;
        await execute(provider(input => {
            const prompt = input.messages[1].content;
            expect(prompt.indexOf('Tagged prior report.')).toBeLessThan(prompt.indexOf('Second chronological report.'));
        }));
        const active = lore.getScopeState(chat.chatId).value.activeWorldKeys;
        expect(active[0]).toBe(second);
        expect(active).not.toContain(oldReportId);
    });

    test('groups location breadcrumbs, includes constraints and wider currents, and excludes relational map data', async () => {
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'wp-tree', operations: [
            { op: 'create', book: bookName, category: 'LOC', label: 'Docks', parentId: lore.catalog({ scopeId: chat.chatId }).find(row => row.label === 'Old Ward').id,
                content: 'The docks border the ward.' },
            { op: 'create', book: bookName, category: 'NPC', label: 'Captain Venn', content: 'Captain Venn lives in Old Ward.' },
            { op: 'create', book: bookName, category: 'FAC', label: 'Trade League', content: 'The league sets regional tariffs.' },
            { op: 'create', book: bookName, category: 'EVENT', label: 'Flood season', content: 'The region enters flood season.' },
            { op: 'create', book: bookName, category: 'NPC', label: 'Captain Seed', content: 'An obsolete individual seed lives in Old Ward.',
                extensions: { rpgCategory: 'NPC', rpgSkeleton: true } },
        ] });
        const wardId = lore.catalog({ scopeId: chat.chatId }).find(row => row.label === 'Old Ward').id;
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'wp-map', operations: [{
            op: 'setMap', id: wardId, document: { version: 3, site: 'Old Ward', kind: 'SETTLEMENT',
                areas: [{ id: 'vault', name: 'private vault', knowledge: 'UNREVEALED', geometry: ['private coordinates'], connections: [] }], assets: [] },
        }] });
        await execute(provider(request => {
            const system = request.messages[0].content;
            const prompt = request.messages[1].content;
            expect(system).toContain('Queued world policy');
            expect(system).toContain('RUNTIME CONTRACT (AUTHORITATIVE)');
            expect(system).toContain('READ-ONLY CONSTRAINTS');
            expect(prompt).toContain('Old Ward :: Docks');
            expect(prompt).toContain('Captain Venn lives in Old Ward');
            expect(prompt).toContain('regional tariffs');
            expect(prompt).toContain('flood season');
            expect(prompt).not.toContain('private');
            expect(prompt).not.toContain('obsolete individual seed');
        }));
        expect(state.getGenerationRun(queued.runId).jobs.find(row => row.id === job.id).output.selectedLocations).toEqual(['Old Ward']);
        expect(JSON.stringify(lore.getMap(wardId).document)).toContain('private coordinates');
    });

    test('exclusion rules apply to scoped location roots instead of book display names', async () => {
        field('worldProgressionExclusionList', 'old ward');
        // Queue-time configuration remains authoritative for an already queued run.
        const snapshot = state.getGenerationRun(queued.runId).promptSnapshot;
        snapshot.components['campaign-config'].value.worldProgressionExclusionList = 'old ward';
        state.database.prepare('UPDATE multihog_generation_runs SET prompt_snapshot_json = ? WHERE id = ?')
            .run(JSON.stringify(snapshot), queued.runId);
        await execute(provider(request => {
            expect(request.messages[1].content).toContain('(none; write Wider Currents only)');
            expect(request.messages[1].content).not.toContain('canal-side ward');
        }));
    });

    test('four failed reports hold the turn barrier and leave timer, lore and history unchanged', async () => {
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        state.database.prepare("UPDATE multihog_generation_jobs SET status = 'queued', attempt_count = 0 WHERE id = ?").run(job.id);
        const coordinator = new GenerationCoordinator(state, { chats, lore, directories, readSecret: () => 'fixture-secret',
            provider: provider(() => {}, '') });
        for (let attempt = 0; attempt < 4; attempt++) {
            await coordinator.waitForIdle();
            if (attempt < 3) state.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(job.id);
        }
        const run = state.getGenerationRun(queued.runId);
        expect(run.jobs.find(row => row.id === job.id)).toMatchObject({ status: 'failed', attempts: 4,
            error: expect.objectContaining({ code: 'WORLD_PROGRESSION_EMPTY' }) });
        expect(run.status).toBe('barrier_failed');
        expect(state.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(false);
        expect(reports()).toHaveLength(1);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test('a due automatic turn compresses its backlog and creates its report in one variant-owned commit', async () => {
        field('worldProgressionConsolidateEnabled', true);
        field('worldProgressionConsolidateInterval', 2);
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'second-raw-report', operations: [{ op: 'create', book: bookName,
            category: 'WORLD', label: 'Day 1 afternoon', content: 'SECOND RAW BODY', extensions: { rpgWorldProgression: {} } }] });
        const beforeHistory = lore.listHistory(chat.chatId).length, scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const requests = [];
        await execute({ async *dispatch(input) {
            requests.push(input);
            if (input.purpose === 'world-progression') {
                expect(input.messages[1].content).toContain('Combined historical pressures');
                expect(input.messages[1].content).not.toContain('SECOND RAW BODY');
                expect(reports()).toHaveLength(2);
            }
            yield { type: 'delta', text: input.purpose === 'world-consolidation' ? 'Combined historical pressures.'
                : '## Old Ward\nThe port tightens credit.\n\n## Wider Currents\nTrade shifts.' };
            yield { type: 'done', finishReason: 'stop' };
        } });
        expect(requests.map(row => row.purpose)).toEqual(['world-consolidation', 'world-progression']);
        expect(reports()).toHaveLength(2);
        const run = state.getGenerationRun(queued.runId);
        expect(run.mode).not.toBe('manual');
        const output = run.jobs.find(row => row.id === job.id).output;
        expect(output.consolidation).toMatchObject({ survivorId: oldReportId, count: 2 });
        expect(lore.getScopeState(chat.chatId).value.activeWorldKeys).toEqual([oldReportId, output.created[0].id]);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').revision).toBe(scheduler.revision + 1);
        expect(lore.listHistory(chat.chatId)).toHaveLength(beforeHistory + 1);
        const effect = state.database.prepare('SELECT 1 FROM multihog_variant_effect_sets WHERE variant_id = ?').get(run.selectedVariantId);
        expect(effect).toBeTruthy();
    });

    test.each(['tracker', 'scheduler', 'map', 'campaign-config', 'scope', 'book', 'association'])
    ('rejects a concurrent %s edit without report, history, watermark or job acknowledgement', async kind => {
        const before = lore.getBook(bookName);
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        await expect(execute(provider(() => {
            if (['tracker', 'scheduler', 'map', 'campaign-config'].includes(kind)) {
                state.database.prepare(`UPDATE multihog_components SET revision = revision + 1
                    WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = ?`).run(chat.chatId, kind);
            } else if (kind === 'scope') {
                const scope = lore.getScopeState(chat.chatId);
                lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: scope.revision, mutationId: 'concurrent-scope',
                    state: { ...scope.value, pinnedRouterKeys: [oldReportId] } });
            } else if (kind === 'book') {
                const changed = structuredClone(before); changed.entries[0].content += ' Hand edit.';
                lore.replaceBook(bookName, changed, { expectedRevision: lore.getBookRevision(bookName) });
            } else {
                lore.replaceBook('New association', { entries: {} }, { scopeId: chat.chatId });
            }
        }))).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(reports()).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler').value).toEqual(scheduler.value);
        expect(state.getGenerationRun(queued.runId).jobs.find(row => row.id === job.id).status).toBe('running');
    });

    test.each(['length', 'max_tokens', 'content_filter'])('does not commit a %s partial report', async finishReason => {
        await expect(execute({ async *dispatch() { yield { type: 'delta', text: 'Partial prose.' }; yield { type: 'done', finishReason }; } }))
            .rejects.toMatchObject({ code: 'WORLD_PROGRESSION_INCOMPLETE' });
        expect(reports()).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test.each([
        ['', 'WORLD_PROGRESSION_EMPTY'],
        ['[MAP]unauthorized objective data[/MAP]', 'WORLD_PROGRESSION_INVALID_REPORT'],
        ['[CORE]unauthorized identity[/CORE]', 'WORLD_PROGRESSION_INVALID_REPORT'],
        ['é'.repeat(1024 * 1024 + 1), 'WORLD_PROGRESSION_RESPONSE_TOO_LARGE'],
    ])('rejects invalid/bounded output without changing live report data (case %#)', async (output, code) => {
        await expect(execute(provider(() => {}, output))).rejects.toMatchObject({ code });
        expect(reports()).toHaveLength(1);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
    });

    test('refuses a shared report book before dispatch, and rechecks a share added during dispatch', async () => {
        await expect(execute(provider(() => lore.attachBookToScope('foreign-scope', bookName))))
            .rejects.toMatchObject({ code: 'JOB_LORE_SCOPE_CONFLICT' });
        let dispatched = false;
        await expect(execute(provider(() => { dispatched = true; }))).rejects.toMatchObject({ code: 'WORLD_REPORT_SCOPE_CONFLICT' });
        expect(dispatched).toBe(false);
        expect(reports()).toHaveLength(1);
        expect(lore.catalog({ scopeId: 'foreign-scope' })).toHaveLength(4);
    });

    test.each([false, true])('a first report allocates its own book without adopting ordinary or foreign lore (name collision: %s)', async collide => {
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'remove-old-report', operations: [{ op: 'delete', id: oldReportId }] });
        if (collide) lore.replaceBook('Campaign_World', { entries: { 0: { comment: 'Foreign canon', content: 'Unrelated foreign body.' } } },
            { scopeId: 'foreign-scope' });
        const ordinaryBefore = lore.getBook(bookName);
        await execute(provider(input => { expect(input.messages[1].content).not.toContain('Unrelated foreign body.'); }));
        expect(lore.getBook(bookName)).toEqual(ordinaryBefore);
        expect(reports()).toHaveLength(1);
        expect(reports()[0].book).toBe(collide ? `Campaign_World (${chat.chatId})` : 'Campaign_World');
        if (collide) expect(lore.getBook('Campaign_World').entries[0].content).toBe('Unrelated foreign body.');
    });

    test('a creation-name collision during dispatch cannot attach or overwrite a new foreign book', async () => {
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'remove-old-report', operations: [{ op: 'delete', id: oldReportId }] });
        await expect(execute(provider(() => lore.replaceBook('Campaign_World', { entries: { 0: {
            comment: 'Foreign canon', content: 'New foreign body.' } } }, { scopeId: 'foreign-scope' }))))
            .rejects.toMatchObject({ code: 'JOB_LORE_SCOPE_CONFLICT' });
        expect(reports()).toEqual([]);
        expect(lore.listScopeBooks(chat.chatId)).not.toContain('Campaign_World');
        expect(lore.getBook('Campaign_World').entries[0].content).toBe('New foreign body.');
    });

    test.each([null, [0], [1, 1], ['1'], Array.from({ length: 65 }, (_, index) => index + 1)])
    ('rejects malformed or unbounded scope association checks (case %#)', expectedScopeBookIds => {
        expect(() => state.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
            loreChecks: { expectedScopeRevision: 0, expectedBookRevisions: {}, expectedScopeBookIds } }))
            .toThrow(expect.objectContaining({ code: 'INVALID_JOB_INPUT_CHECKS' }));
        expect(state.getGenerationRun(queued.runId).jobs.find(row => row.id === job.id).status).toBe('running');
    });

    test('rolls back report, activation, timer, history and acknowledgement on a commit failure, then retries once', async () => {
        const scheduler = state.getComponent('campaign', chat.chatId, 'scheduler');
        const scope = lore.getScopeState(chat.chatId);
        state.testHooks.beforeCommit = () => { throw new Error('World commit fault'); };
        await expect(execute(provider())).rejects.toThrow('World commit fault');
        delete state.testHooks.beforeCommit;
        expect(reports()).toHaveLength(1);
        expect(lore.getScopeState(chat.chatId)).toEqual(scope);
        expect(state.getComponent('campaign', chat.chatId, 'scheduler')).toEqual(scheduler);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        await execute(provider());
        expect(reports()).toHaveLength(2);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
    });
});
