import crypto from 'node:crypto';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MULTIHOG_COMPONENTS } from '../public/scripts/multihog/schema-registry.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
import { chatReaderForRebuild } from '../src/multihog/derived-rebuild.js';
import { pruneVariantEffectData } from '../src/multihog/effect-retention.js';

function makeDirectories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-variant-effects-'));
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

function effectRow(database, variantId) {
    const row = database.prepare(`SELECT e.effect_json, e.checksum, e.raw_bytes, b.compressed_json FROM multihog_variant_effect_sets e
        LEFT JOIN multihog_variant_effect_blobs b ON b.checksum = e.checksum WHERE e.variant_id = ?`).get(variantId);
    const text = row.effect_json.length ? Buffer.from(row.effect_json).toString('utf8') : zlib.gunzipSync(row.compressed_json).toString('utf8');
    return { text, checksum: row.checksum, rawBytes: Number(row.raw_bytes), effect: JSON.parse(text) };
}

describe('variant-owned derived state', () => {
    let directories;
    let app;
    let chats;
    let lorebooks;
    let multihog;
    let chat;

    beforeEach(() => {
        directories = makeDirectories();
        app = new AppStateRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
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

    function commitField(component, path, value, { variantId, mutationId, revision }) {
        return multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component, expectedRevision: revision,
            mutationId, variantId, operations: [{ type: 'set', path, value }],
        });
    }

    function historicalTimeline() {
        const profile = multihog.saveGenerationProfile({ name: 'Rebuild provider', provider: 'openrouter',
            config: { model: 'fixture/model' }, secretRefs: {}, expectedRevision: 0, mutationId: 'rebuild-profile' });
        const profileText = JSON.stringify(profile);
        chats.database.prepare(`INSERT INTO multihog_rebuild_profiles(chat_id, profile_json, checksum, updated_at)
            VALUES (?, ?, ?, ?)`).run(chat.chatId, profileText, crypto.createHash('sha256').update(profileText).digest('hex'), Date.now());
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
            expectedRevision: 0, mutationId: 'rebuild-disable-lore', operations: [{ type: 'set', path: 'routerEnabled', value: false }] });
        const first = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'historical-first', operations: [{ type: 'message.append', payload: {
                name: 'Narrator', mes: 'Original past', swipes: ['Original past'], swipe_id: 0,
            } }] });
        const message = chats.getChat(chat.chatId).messages[0];
        const catalog = chats.listMessageVariants({ chatId: chat.chatId, messageId: message.message_id });
        const alternate = chats.commitChat({ chatId: chat.chatId, expectedRevision: first.revision,
            loadToken: first.loadToken, mutationId: 'historical-alternate', operations: [{ type: 'message.replace',
                messageId: message.message_id, payload: { ...message, mes: 'Alternate past',
                    swipes: ['Original past', 'Alternate past'], swipe_id: 1 } }] });
        const incoming = chats.listMessageVariants({ chatId: chat.chatId, messageId: message.message_id }).selectedVariantId;
        const original = chats.selectMessageVariant({ chatId: chat.chatId, messageId: message.message_id,
            variantId: catalog.selectedVariantId, expectedRevision: alternate.revision, loadToken: alternate.loadToken,
            mutationId: 'historical-return-original' });
        commitField('tracker', 'currentMemo', '[TIME]\nCurrent Time: 01:00 PM, Day 1\n[/TIME]', {
            variantId: catalog.selectedVariantId, mutationId: 'historical-effect-a', revision: 0,
        });
        const last = chats.commitChat({ chatId: chat.chatId, expectedRevision: original.revision,
            loadToken: original.loadToken, mutationId: 'historical-next', operations: [
                { type: 'message.append', payload: { name: 'Player', is_user: true, mes: 'Later question' } },
                { type: 'message.append', payload: { name: 'Narrator', mes: 'Future reply' } },
            ] });
        const future = chats.getChat(chat.chatId).messages[2];
        const futureVariant = chats.listMessageVariants({ chatId: chat.chatId, messageId: future.message_id }).selectedVariantId;
        commitField('tracker', 'currentMemo', '[TIME]\nCurrent Time: 02:00 PM, Day 1\n[/TIME]', {
            variantId: futureVariant, mutationId: 'historical-effect-c', revision: 1,
        });
        return { last, messageId: message.message_id, incoming, futureId: future.message_id };
    }

    test('historical selection atomically rewinds and queues prefix-isolated durable re-derivation', async () => {
        const history = historicalTimeline();
        const request = { chatId: chat.chatId, messageId: history.messageId, variantId: history.incoming,
            expectedRevision: history.last.revision, loadToken: history.last.loadToken, mutationId: 'historical-select' };
        const selected = chats.selectMessageVariant(request);
        expect(selected.rebuild.turns).toHaveLength(2);
        expect(chats.selectMessageVariant(request).rebuild).toEqual(selected.rebuild);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toBeUndefined();
        expect(chats.getChat(chat.chatId).messages.map(message => message.mes)).toEqual(['Alternate past', 'Later question', 'Future reply']);
        const firstRun = multihog.getGenerationRun(selected.rebuild.runId);
        expect(chatReaderForRebuild(chats, { ...firstRun, promptSnapshot: { rebuild: { throughMessageId: history.messageId } } })
            .getChat(chat.chatId).messages.map(message => message.mes)).toEqual(['Alternate past']);
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(false);
        expect(() => chats.queueGeneration({ chatId: chat.chatId, expectedRevision: selected.revision,
            loadToken: selected.loadToken, mutationId: 'during-rebuild', userMessage: { is_user: true, mes: 'Too soon' } }))
            .toThrow(expect.objectContaining({ code: 'TURN_BARRIER_PENDING' }));
        const prompts = [];
        const provider = { async *dispatch(request) {
            prompts.push(request);
            const time = prompts.length === 1 ? '03:00 PM' : '04:00 PM';
            yield { type: 'delta', text: `[TIME]\nCurrent Time: ${time}, Day 1\n[/TIME]` };
        } };
        await new GenerationCoordinator(multihog, { chats, lore: lorebooks, directories, provider, readSecret: () => '' }).waitForIdle();
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(prompts.map(request => request.purpose)).toEqual(['state-tracker', 'state-tracker']);
        expect(JSON.stringify(prompts[0].messages)).toContain('Alternate past');
        expect(JSON.stringify(prompts[0].messages)).not.toContain('Future reply');
        expect(JSON.stringify(prompts[1].messages)).toContain('Future reply');
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('04:00 PM');
        expect(effectRow(chats.database, history.incoming).effect.components.tracker.fields.currentMemo.after.value)
            .toContain('03:00 PM');
        const futureVariant = chats.listMessageVariants({ chatId: chat.chatId, messageId: history.futureId }).selectedVariantId;
        expect(effectRow(chats.database, futureVariant).effect.components.tracker.fields.currentMemo.after.value)
            .toContain('04:00 PM');
        expect(chats.getChat(chat.chatId).messages[2].message_id).toBe(history.futureId);
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('historical keyword replay uses the committed scope and each turn owns its own effects', async () => {
        const history = historicalTimeline();
        const scopeId = 'independent-history-scope';
        commitField('campaign-config', 'lorebookScopeId', scopeId, { mutationId: 'rebuild-scoped-config', revision: 0 });
        const book = lorebooks.replaceBook('History NPCs', { entries: {
            0: { uid: 0, comment: 'Alternate', key: ['Alternate'], content: 'Earlier NPC.', extensions: { rpgCategory: 'NPC' } },
            1: { uid: 1, comment: 'Future', key: ['Future'], content: 'Later NPC.', extensions: { rpgCategory: 'NPC' } },
        } }, { scopeId });
        const earlier = book.data.entries[0].extensions.multihogStableId;
        const later = book.data.entries[1].extensions.multihogStableId;
        const selected = chats.selectMessageVariant({ chatId: chat.chatId, messageId: history.messageId,
            variantId: history.incoming, expectedRevision: history.last.revision,
            loadToken: history.last.loadToken, mutationId: 'scoped-historical-rebuild' });
        const provider = { async *dispatch() { yield { type: 'delta', text: 'NO_CHANGES_DETECTED' }; } };
        await new GenerationCoordinator(multihog, { chats, lore: lorebooks, directories, provider, readSecret: () => '' }).waitForIdle();
        expect(multihog.getGenerationRun(selected.rebuild.runId).status).toBe('finalized');
        expect(lorebooks.getScopeState(scopeId).value.keywordActivatedKeys).toEqual([earlier, later]);
        expect(lorebooks.getScopeState(chat.chatId).value).toEqual({});
        expect(effectRow(chats.database, history.incoming).effect.lore.scopeFields.keywordActivatedKeys.after.value).toEqual([earlier]);
        const future = chats.listMessageVariants({ chatId: chat.chatId, messageId: history.futureId }).selectedVariantId;
        expect(effectRow(chats.database, future).effect.lore.scopeFields.keywordActivatedKeys.after.value).toEqual([earlier, later]);
        const events = multihog.listEvents().filter(event => event.type === 'lore:changed' && event.generationId === selected.rebuild.runId);
        expect(events.map(event => event.variantId)).toEqual(expect.arrayContaining([history.incoming, future]));
    });

    test('a historical hand-edit conflict leaves the message, effects and job queue untouched', () => {
        const history = historicalTimeline();
        commitField('tracker', 'currentMemo', 'Hand edit', { mutationId: 'historical-hand-edit', revision: 2 });
        expect(() => chats.selectMessageVariant({ chatId: chat.chatId, messageId: history.messageId,
            variantId: history.incoming, expectedRevision: history.last.revision,
            loadToken: history.last.loadToken, mutationId: 'historical-conflict' }))
            .toThrow(expect.objectContaining({ code: 'VARIANT_EFFECT_CONFLICT' }));
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('Original past');
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toBe('Hand edit');
        expect(chats.database.prepare('SELECT count(*) AS count FROM multihog_generation_runs').get().count).toBe(0);
    });

    test('historical rebuild rolls back before commit and resumes its acknowledged queue after restart', async () => {
        const history = historicalTimeline();
        const request = { chatId: chat.chatId, messageId: history.messageId, variantId: history.incoming,
            expectedRevision: history.last.revision, loadToken: history.last.loadToken, mutationId: 'restart-rebuild' };
        chats.testHooks.beforeCommit = () => { throw new Error('rebuild rollback'); };
        expect(() => chats.selectMessageVariant(request)).toThrow('rebuild rollback');
        delete chats.testHooks.beforeCommit;
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('Original past');
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('02:00 PM');
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).requiredPending).toBe(0);
        const selected = chats.selectMessageVariant(request);
        multihog.close(); lorebooks.close(); chats.close();
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        lorebooks = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        multihog = new MultihogRepository(directories.root);
        expect(chats.selectMessageVariant(request).rebuild.runId).toBe(selected.rebuild.runId);
        const provider = { async *dispatch() { yield { type: 'delta', text: '[TIME]\nCurrent Time: 03:00 PM, Day 1\n[/TIME]' }; } };
        await new GenerationCoordinator(multihog, { chats, lore: lorebooks, directories, provider, readSecret: () => '' }).waitForIdle();
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('03:00 PM');
    });

    test('corruption recovery replays the acknowledged rewind and rebuild including deduplicated effects', async () => {
        const history = historicalTimeline();
        await maintainRecoveryBases(chats);
        const selected = chats.selectMessageVariant({ chatId: chat.chatId, messageId: history.messageId,
            variantId: history.incoming, expectedRevision: history.last.revision, loadToken: history.last.loadToken,
            mutationId: 'corruption-rebuild' });
        const provider = { async *dispatch() { yield { type: 'delta', text: '[TIME]\nCurrent Time: 07:00 PM, Day 1\n[/TIME]' }; } };
        await new GenerationCoordinator(multihog, { chats, lore: lorebooks, directories, provider, readSecret: () => '' }).waitForIdle();
        multihog.close(); multihog = null; lorebooks.close(); lorebooks = null;
        chats.close(); chats = null; app.close(); app = null;
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable rebuild database');
        recoverUserStateDatabase(directories);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('Alternate past');
        expect(multihog.getGenerationRun(selected.rebuild.runId).status).toBe('finalized');
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('07:00 PM');
        expect(effectRow(chats.database, history.incoming).effect.components.tracker.fields.currentMemo.after.value).toContain('07:00 PM');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test('historical context failures cannot be waived into an unvalidated replay', () => {
        const history = historicalTimeline();
        const selected = chats.selectMessageVariant({ chatId: chat.chatId, messageId: history.messageId,
            variantId: history.incoming, expectedRevision: history.last.revision, loadToken: history.last.loadToken,
            mutationId: 'context-waiver-test' });
        const context = multihog.getGenerationRun(selected.rebuild.runId).jobs.find(job => job.kind === 'derived-rebuild-context');
        chats.database.prepare("UPDATE multihog_generation_jobs SET status = 'failed' WHERE id = ?").run(context.id);
        chats.database.prepare("UPDATE multihog_generation_runs SET status = 'barrier_failed' WHERE id = ?").run(selected.rebuild.runId);
        const run = multihog.getGenerationRun(selected.rebuild.runId);
        expect(() => multihog.waiveFailedJobs({ runId: run.id, jobIds: [context.id], inputRevisions: run.inputRevisions,
            expectedRevision: selected.revision, mutationId: 'waive-missing-context' }))
            .toThrow(expect.objectContaining({ code: 'REBUILD_CONTEXT_WAIVER_REJECTED' }));
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(false);
    });

    test('pruning keeps selected pictures and invalidated markers; selecting a pruned variant recomputes it', async () => {
        const history = historicalTimeline();
        const before = chats.listMessageVariants({ chatId: chat.chatId, messageId: history.messageId }).selectedVariantId;
        expect(pruneVariantEffectData(chats.database, 0).bytes).toBe(0);
        expect(chats.database.prepare('SELECT selected, raw_bytes FROM multihog_variant_effect_sets WHERE variant_id = ?')
            .get(before).raw_bytes).toBeGreaterThan(0);
        const marker = chats.database.prepare('SELECT raw_bytes, invalidated_at FROM multihog_variant_effect_sets WHERE variant_id = ?')
            .get(history.incoming);
        expect(marker.raw_bytes).toBe(0);
        expect(marker.invalidated_at).not.toBeNull();
        commitField('tracker', 'lastDelta', 'Later field', { variantId: before, mutationId: 'post-prune-field', revision: 2 });
        expect(chats.database.prepare('SELECT raw_bytes FROM multihog_variant_effect_sets WHERE variant_id = ?')
            .get(history.incoming).raw_bytes).toBe(0);
        const selected = chats.selectMessageVariant({ chatId: chat.chatId, messageId: history.messageId,
            variantId: history.incoming, expectedRevision: history.last.revision, loadToken: history.last.loadToken, mutationId: 'select-pruned' });
        expect(selected.rebuild.turns).toHaveLength(2);
        const provider = { async *dispatch() { yield { type: 'delta', text: '[TIME]\nCurrent Time: 05:00 PM, Day 1\n[/TIME]' }; } };
        await new GenerationCoordinator(multihog, { chats, lore: lorebooks, directories, provider, readSecret: () => '' }).waitForIdle();
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(effectRow(chats.database, history.incoming).effect.components.tracker.fields.currentMemo.after.value).toContain('05:00 PM');
        expect(chats.database.prepare('SELECT invalidated_at FROM multihog_variant_effect_sets WHERE variant_id = ?')
            .get(history.incoming).invalidated_at).toBeNull();
    });

    test.each(['replace', 'delete', 'reorder', 'snapshot', 'clear'])('historical %s rewinds and queues only the remaining transcript', async kind => {
        const history = historicalTimeline();
        const messages = chats.getChat(chat.chatId).messages;
        const operations = {
            replace: [{ type: 'message.replace', messageId: history.messageId, payload: { ...messages[0], mes: 'Edited past' } }],
            delete: [{ type: 'message.delete', messageId: history.messageId }],
            reorder: [{ type: 'messages.reorder', messageIds: messages.map(row => row.message_id).reverse() }],
            snapshot: [{ type: 'snapshot.replace', messages: [{ ...messages[0], mes: 'Edited snapshot' }, ...messages.slice(1)] }],
            clear: [{ type: 'messages.clear', confirm: 'CLEAR_CHAT' }],
        }[kind];
        const committed = chats.commitChat({ chatId: chat.chatId, expectedRevision: history.last.revision,
            loadToken: history.last.loadToken, mutationId: `historical-${kind}`, operations });
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toBeUndefined();
        if (kind === 'clear') { expect(committed.rebuild).toBeNull(); expect(chats.getChat(chat.chatId).messages).toEqual([]); }
        else {
            expect(committed.rebuild.required).toBe(true);
            const provider = { async *dispatch() { yield { type: 'delta', text: '[TIME]\nCurrent Time: 06:00 PM, Day 1\n[/TIME]' }; } };
            await new GenerationCoordinator(multihog, { chats, lore: lorebooks, directories, provider, readSecret: () => '' }).waitForIdle();
            expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        }
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test('deleting a selected historical swipe with a pruned replacement rebuilds the surviving variant', async () => {
        const history = historicalTimeline();
        const catalog = chats.listMessageVariants({ chatId: chat.chatId, messageId: history.messageId });
        pruneVariantEffectData(chats.database, 0);
        const deleted = chats.deleteMessageVariant({ chatId: chat.chatId, messageId: history.messageId,
            variantId: catalog.selectedVariantId, expectedRevision: history.last.revision,
            loadToken: history.last.loadToken, mutationId: 'delete-old-selected' });
        expect(deleted.message).toMatchObject({ mes: 'Alternate past', swipe_id: 0, swipes: ['Alternate past'] });
        expect(deleted.rebuild.turns).toHaveLength(2);
        const provider = { async *dispatch() { yield { type: 'delta', text: '[TIME]\nCurrent Time: 08:00 PM, Day 1\n[/TIME]' }; } };
        await new GenerationCoordinator(multihog, { chats, lore: lorebooks, directories, provider, readSecret: () => '' }).waitForIdle();
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.currentMemo).toContain('08:00 PM');
        expect(chats.listMessageVariants({ chatId: chat.chatId, messageId: history.messageId }).variants).toHaveLength(1);
    });

    test('identical effect payloads share one checksum-addressed compressed blob', () => {
        for (const name of ['Dedup A', 'Dedup B']) {
            const target = chats.createChat({ kind: 'character', ownerKey: 'sera', name,
                messages: [{ name: 'Narrator', mes: 'Same' }], mutationId: `create-${name}` });
            const message = chats.getChat(target.chatId).messages[0];
            const variantId = chats.listMessageVariants({ chatId: target.chatId, messageId: message.message_id }).selectedVariantId;
            multihog.commitComponent({ scope: 'campaign', scopeId: target.chatId, component: 'tracker',
                expectedRevision: 0, mutationId: `effect-${name}`, variantId,
                operations: [{ type: 'set', path: 'currentMemo', value: 'Shared memo' }] });
        }
        const stored = chats.database.prepare('SELECT checksum, length(effect_json) AS inlineBytes FROM multihog_variant_effect_sets').all();
        expect(stored).toHaveLength(2);
        expect(stored[0].checksum).toBe(stored[1].checksum);
        expect(stored.every(row => row.inlineBytes === 0)).toBe(true);
        expect(chats.database.prepare('SELECT count(*) AS count FROM multihog_variant_effect_blobs').get().count).toBe(1);
    });

    test('full snapshots cannot switch a derived swipe behind the variant selector', () => {
        const first = chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'swipe-guard-append', operations: [{ type: 'message.append', payload: {
                name: 'Narrator', mes: 'A', swipe_id: 0, swipes: ['A', 'B'],
            } }],
        });
        const message = chats.getChat(chat.chatId).messages[0];
        const variantId = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(message.message_id).variant_id;
        commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Belongs to A', {
            variantId, mutationId: 'swipe-guard-effect', revision: 0,
        });
        const switched = { ...message, mes: 'B', swipe_id: 1 };
        for (const [mutationId, operations] of [
            ['swipe-guard-replace', [{ type: 'message.replace', messageId: message.message_id, payload: switched }]],
            ['swipe-guard-snapshot', [{ type: 'snapshot.replace', messages: [switched] }]],
        ]) {
            expect(() => chats.commitChat({ chatId: chat.chatId, expectedRevision: first.revision,
                loadToken: first.loadToken, mutationId, operations }))
                .toThrow(expect.objectContaining({ code: 'VARIANT_SELECTION_REQUIRED' }));
        }
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('A');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toBe('Belongs to A');
    });

    test('variant catalog supplies IDs for swipe slots and selecting an older slot retains the complete swipe list', () => {
        const first = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'slot-a', operations: [{ type: 'message.append', payload: {
                name: 'Narrator', mes: 'A', swipe_id: 0, swipes: ['A'], swipe_info: [{ extra: {} }],
            } }] });
        const message = chats.getChat(chat.chatId).messages[0];
        const variantA = chats.listMessageVariants({ chatId: chat.chatId, messageId: message.message_id }).selectedVariantId;
        const second = chats.commitChat({ chatId: chat.chatId, expectedRevision: first.revision,
            loadToken: first.loadToken, mutationId: 'slot-b', operations: [{ type: 'message.replace',
                messageId: message.message_id, payload: { ...message, mes: 'B', swipe_id: 1,
                    swipes: ['A', 'B'], swipe_info: [{ extra: {} }, { extra: {} }] } }] });
        const catalog = chats.listMessageVariants({ chatId: chat.chatId, messageId: message.message_id });
        expect(catalog.variants.map(item => item.swipeId)).toEqual([0, 1]);
        expect(catalog.variants[0].variantId).toBe(variantA);
        const selected = chats.selectMessageVariant({ chatId: chat.chatId, messageId: message.message_id,
            variantId: variantA, expectedRevision: second.revision, loadToken: second.loadToken,
            mutationId: 'select-slot-a' });
        expect(selected.message).toMatchObject({ mes: 'A', swipe_id: 0, swipes: ['A', 'B'] });
        expect(chats.getChat(chat.chatId).messages[0].swipes).toEqual(['A', 'B']);
    });

    test('deleting an unselected swipe compacts durable slots without changing derived state', () => {
        let identity = chat;
        for (const [index, text] of ['A', 'B', 'C'].entries()) {
            const previous = chats.getChat(chat.chatId).messages[0];
            identity = chats.commitChat({ chatId: chat.chatId, expectedRevision: identity.revision,
                loadToken: identity.loadToken, mutationId: `delete-slot-build-${index}`,
                operations: [{ type: previous ? 'message.replace' : 'message.append',
                    ...(previous ? { messageId: previous.message_id } : {}),
                    payload: { name: 'Narrator', mes: text, swipe_id: index,
                        swipes: ['A', 'B', 'C'].slice(0, index + 1) } }] });
        }
        const messageId = chats.getChat(chat.chatId).messages[0].message_id;
        const catalog = chats.listMessageVariants({ chatId: chat.chatId, messageId });
        const selected = catalog.selectedVariantId;
        const removed = chats.deleteMessageVariant({ chatId: chat.chatId, messageId,
            variantId: catalog.variants[0].variantId, expectedRevision: identity.revision,
            loadToken: identity.loadToken, mutationId: 'delete-unselected-a' });
        expect(removed.message).toMatchObject({ mes: 'C', swipe_id: 1, swipes: ['B', 'C'] });
        expect(chats.listMessageVariants({ chatId: chat.chatId, messageId }).variants)
            .toMatchObject([{ swipeId: 0 }, { swipeId: 1, variantId: selected }]);
        chats.close();
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        expect(chats.listMessageVariants({ chatId: chat.chatId, messageId }).variants)
            .toMatchObject([{ swipeId: 0 }, { swipeId: 1, variantId: selected }]);
        expect(chats.deleteMessageVariant({ chatId: chat.chatId, messageId,
            variantId: catalog.variants[0].variantId, expectedRevision: identity.revision,
            loadToken: identity.loadToken, mutationId: 'delete-unselected-a' })).toMatchObject(removed);
        expect(() => chats.selectMessageVariant({ chatId: chat.chatId, messageId,
            variantId: catalog.variants[0].variantId, expectedRevision: removed.revision,
            loadToken: removed.loadToken, mutationId: 'select-deleted' }))
            .toThrow(expect.objectContaining({ code: 'MESSAGE_VARIANT_NOT_FOUND' }));
        const secondCatalog = chats.listMessageVariants({ chatId: chat.chatId, messageId });
        const removedAgain = chats.deleteMessageVariant({ chatId: chat.chatId, messageId,
            variantId: secondCatalog.variants[0].variantId, expectedRevision: removed.revision,
            loadToken: removed.loadToken, mutationId: 'delete-unselected-b' });
        expect(removedAgain.message).toMatchObject({ mes: 'C', swipe_id: 0, swipes: ['C'] });
        expect(chats.listMessageVariants({ chatId: chat.chatId, messageId }).variants)
            .toMatchObject([{ swipeId: 0, variantId: selected }]);
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(chats.database.prepare('PRAGMA quick_check').all()[0].quick_check).toBe('ok');
    });

    test('deleting the selected swipe switches effects atomically and rolls back on conflict', () => {
        const first = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'delete-selected-first',
            operations: [{ type: 'message.append', payload: {
                name: 'Narrator', mes: 'A', swipe_id: 0, swipes: ['A'],
            } }] });
        const messageId = chats.getChat(chat.chatId).messages[0].message_id;
        const variantA = chats.listMessageVariants({ chatId: chat.chatId, messageId }).selectedVariantId;
        const second = chats.commitChat({ chatId: chat.chatId, expectedRevision: first.revision,
            loadToken: first.loadToken, mutationId: 'delete-selected-second',
            operations: [{ type: 'message.replace', messageId, payload: {
                name: 'Narrator', mes: 'B', swipe_id: 1, swipes: ['A', 'B'],
            } }] });
        const variantB = chats.listMessageVariants({ chatId: chat.chatId, messageId }).selectedVariantId;
        commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Memo B', {
            variantId: variantB, mutationId: 'delete-selected-effect-b', revision: 0,
        });
        const selectA = chats.selectMessageVariant({ chatId: chat.chatId, messageId, variantId: variantA,
            expectedRevision: second.revision, loadToken: second.loadToken, mutationId: 'delete-selected-select-a' });
        commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Memo A', {
            variantId: variantA, mutationId: 'delete-selected-effect-a',
            revision: multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).revision,
        });
        const selectB = chats.selectMessageVariant({ chatId: chat.chatId, messageId, variantId: variantB,
            expectedRevision: selectA.revision, loadToken: selectA.loadToken, mutationId: 'delete-selected-select-b' });
        const request = { chatId: chat.chatId, messageId, variantId: variantB,
            expectedRevision: selectB.revision, loadToken: selectB.loadToken };
        chats.testHooks.beforeCommit = () => { throw new Error('injected failure'); };
        expect(() => chats.deleteMessageVariant({ ...request, mutationId: 'delete-selected-failure' }))
            .toThrow('injected failure');
        delete chats.testHooks.beforeCommit;
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('B');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toBe('Memo B');
        const deleted = chats.deleteMessageVariant({ ...request, mutationId: 'delete-selected-success' });
        expect(deleted.message).toMatchObject({ mes: 'A', swipe_id: 0, swipes: ['A'] });
        expect(deleted.componentRevisions.tracker).toBeGreaterThan(0);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toBe('Memo A');
        expect(chats.database.prepare(`SELECT 1 FROM multihog_variant_effect_sets WHERE variant_id = ?`)
            .get(variantB)).toBeUndefined();
        expect(() => chats.deleteMessageVariant({ ...request, mutationId: 'delete-selected-stale' }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => chats.deleteMessageVariant({ chatId: chat.chatId, messageId,
            variantId: variantA, expectedRevision: deleted.revision, loadToken: deleted.loadToken,
            mutationId: 'delete-final-variant' }))
            .toThrow(expect.objectContaining({ code: 'LAST_MESSAGE_VARIANT' }));
    });

    test('replays an acknowledged swipe deletion after database corruption', async () => {
        const first = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'recovery-first', operations: [{ type: 'message.append',
                payload: { name: 'Narrator', mes: 'A', swipe_id: 0, swipes: ['A'] } }] });
        const messageId = chats.getChat(chat.chatId).messages[0].message_id;
        const second = chats.commitChat({ chatId: chat.chatId, expectedRevision: first.revision,
            loadToken: first.loadToken, mutationId: 'recovery-second', operations: [{ type: 'message.replace',
                messageId, payload: { name: 'Narrator', mes: 'B', swipe_id: 1, swipes: ['A', 'B'] } }] });
        await maintainRecoveryBases(chats);
        const catalog = chats.listMessageVariants({ chatId: chat.chatId, messageId });
        const deleted = chats.deleteMessageVariant({ chatId: chat.chatId, messageId,
            variantId: catalog.variants[0].variantId, expectedRevision: second.revision,
            loadToken: second.loadToken, mutationId: 'recovery-delete-a' });
        expect(deleted.message).toMatchObject({ mes: 'B', swipe_id: 0, swipes: ['B'] });
        multihog.close(); multihog = null;
        lorebooks.close(); lorebooks = null;
        chats.close(); chats = null;
        app.close(); app = null;
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable test database');
        recoverUserStateDatabase(directories);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        expect(chats.getChat(chat.chatId).messages[0]).toMatchObject({ mes: 'B', swipe_id: 0, swipes: ['B'] });
        expect(chats.listMessageVariants({ chatId: chat.chatId, messageId }).variants)
            .toMatchObject([{ swipeId: 0, variantId: catalog.variants[1].variantId }]);
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test.each(['Campaign_NPCs', 'Renamed People'])('swaps tracker, map, scheduler, and lore for book %s, or fails closed', bookName => {
        lorebooks.replaceBook('Campaign_NPCs', { entries: {} }, { scopeId: chat.chatId });
        const appended = chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'append-swipe-a',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', is_user: false, mes: 'First swipe.' } }],
        });
        const messageId = chats.getChat(chat.chatId).messages[0].message_id;
        const variantA = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(messageId).variant_id;
        const trackerA = commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Memo A', {
            variantId: variantA, mutationId: 'tracker-a',
            revision: multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).revision,
        });
        commitField(MULTIHOG_COMPONENTS.MAP, 'dungeonReality', { site: 'A' }, {
            variantId: variantA, mutationId: 'map-a',
            revision: multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.MAP).revision,
        });
        const createdA = lorebooks.commitEntries({
            scopeId: chat.chatId, chatId: chat.chatId, variantId: variantA, mutationId: 'lore-a',
            expectedScopeRevision: lorebooks.getScopeState(chat.chatId).revision,
            operations: [{ op: 'create', book: 'Campaign_NPCs', category: 'NPC', label: 'Sera', keys: ['Sera'], content: 'Alpha.' }],
        });
        const entryA = createdA.created[0].id;
        const scopeA = lorebooks.getScopeState(chat.chatId);
        lorebooks.saveScopeState({
            scopeId: chat.chatId, chatId: chat.chatId, variantId: variantA, mutationId: 'scope-a',
            expectedRevision: scopeA.revision,
            state: { ...scopeA.value, keywordActivatedKeys: [entryA], campaignBooks: ['Campaign_NPCs'] },
        });

        const replaced = chats.commitChat({
            chatId: chat.chatId, expectedRevision: appended.revision, loadToken: appended.loadToken,
            mutationId: 'append-swipe-b',
            operations: [{ type: 'message.replace', messageId, payload: { name: 'Narrator', is_user: false, mes: 'Second swipe.' } }],
        });
        const variantB = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(messageId).variant_id;
        expect(variantB).not.toBe(variantA);
        commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Memo B', {
            variantId: variantB, mutationId: 'tracker-b', revision: trackerA.revision,
        });
        commitField(MULTIHOG_COMPONENTS.MAP, 'dungeonReality', { site: 'B' }, {
            variantId: variantB, mutationId: 'map-b',
            revision: multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.MAP).revision,
        });
        commitField(MULTIHOG_COMPONENTS.SCHEDULER, 'routerLastRunChatLength', 4, {
            variantId: variantB, mutationId: 'scheduler-b',
            revision: multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).revision,
        });
        lorebooks.commitEntries({
            scopeId: chat.chatId, chatId: chat.chatId, variantId: variantB, mutationId: 'lore-b',
            expectedScopeRevision: lorebooks.getScopeState(chat.chatId).revision,
            operations: [
                { op: 'replace', id: entryA, content: 'Beta.' },
                { op: 'create', book: 'Campaign_NPCs', category: 'NPC', label: 'Mira', keys: ['Mira'], content: 'Only on the second swipe.' },
            ],
        });
        const entryB = lorebooks.catalog({ scopeId: chat.chatId }).find(row => row.label === 'Mira').id;
        const scopeB = lorebooks.getScopeState(chat.chatId);
        lorebooks.saveScopeState({
            scopeId: chat.chatId, chatId: chat.chatId, variantId: variantB, mutationId: 'scope-b',
            expectedRevision: scopeB.revision,
            state: { ...scopeB.value, keywordActivatedKeys: [entryA, entryB] },
        });
        if (bookName !== 'Campaign_NPCs') {
            lorebooks.renameBook({ bookId: lorebooks.getBookId('Campaign_NPCs'), name: bookName,
                expectedRevision: lorebooks.getBookRevision('Campaign_NPCs'), mutationId: 'rename-swipe-book' });
        }

        for (const variantId of [variantA, variantB]) {
            const stored = effectRow(chats.database, variantId);
            expect(stored.checksum).toBe(crypto.createHash('sha256').update(stored.text).digest('hex'));
            expect(stored.rawBytes).toBe(Buffer.byteLength(stored.text));
            expect(stored.effect.components.scheduler.fields.routerLastRunChatLength.before).toEqual({ present: false });
        }
        expect(effectRow(chats.database, variantA).effect.components.tracker.fields.currentMemo.before).toEqual({ present: false });
        expect(effectRow(chats.database, variantB).effect.components.tracker.fields.currentMemo.before).toEqual({ present: false });
        expect(effectRow(chats.database, variantA).effect.components.tracker.fields.currentMemo.after.value).toBe('Memo A');
        expect(effectRow(chats.database, variantB).effect.components.tracker.fields.currentMemo.after.value).toBe('Memo B');

        const selectedA = chats.selectMessageVariant({
            chatId: chat.chatId, messageId, variantId: variantA,
            expectedRevision: replaced.revision, loadToken: replaced.loadToken, mutationId: 'select-a',
        });
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('First swipe.');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo).toBe('Memo A');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.MAP).value.dungeonReality).toEqual({ site: 'A' });
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value.routerLastRunChatLength).toBeUndefined();
        expect(lorebooks.getScopeState(chat.chatId).value.keywordActivatedKeys).toEqual([entryA]);
        expect(lorebooks.getScopeState(chat.chatId).value.campaignBooks).toEqual([bookName]);
        expect(lorebooks.readEntries([entryA])[0]).toMatchObject({ book: bookName, entry: { content: 'Alpha.' } });
        expect(lorebooks.readEntries([entryB])).toEqual([]);
        const repeated = chats.selectMessageVariant({
            chatId: chat.chatId, messageId, variantId: variantA,
            expectedRevision: replaced.revision, loadToken: replaced.loadToken, mutationId: 'select-a',
        });
        expect(repeated.revision).toBe(selectedA.revision);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).revision)
            .toBe(selectedA.componentRevisions.tracker);

        const selectedB = chats.selectMessageVariant({
            chatId: chat.chatId, messageId, variantId: variantB,
            expectedRevision: selectedA.revision, loadToken: selectedA.loadToken, mutationId: 'select-b',
        });
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('Second swipe.');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo).toBe('Memo B');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.MAP).value.dungeonReality).toEqual({ site: 'B' });
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.SCHEDULER).value.routerLastRunChatLength).toBe(4);
        expect(lorebooks.getScopeState(chat.chatId).value.keywordActivatedKeys).toEqual([entryA, entryB]);
        expect(lorebooks.readEntries([entryA])[0].entry.content).toBe('Beta.');
        expect(lorebooks.readEntries([entryB])[0].entry.content).toBe('Only on the second swipe.');

        expect(() => chats.selectMessageVariant({
            chatId: chat.chatId, messageId, variantId: variantA,
            expectedRevision: selectedA.revision, loadToken: selectedA.loadToken, mutationId: 'select-stale',
        })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('Second swipe.');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo).toBe('Memo B');

        chats.testHooks.beforeCommit = () => { throw new Error('injected failure'); };
        expect(() => chats.selectMessageVariant({
            chatId: chat.chatId, messageId, variantId: variantA,
            expectedRevision: selectedB.revision, loadToken: selectedB.loadToken, mutationId: 'select-rollback',
        })).toThrow('injected failure');
        delete chats.testHooks.beforeCommit;
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('Second swipe.');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo).toBe('Memo B');
        expect(lorebooks.readEntries([entryA])[0].entry.content).toBe('Beta.');

        const reopenedToken = chats.getLoadIdentity(chat.chatId);
        chats.close();
        lorebooks.close();
        multihog.close();
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        lorebooks = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        multihog = new MultihogRepository(directories.root);
        const afterRestart = chats.selectMessageVariant({
            chatId: chat.chatId, messageId, variantId: variantA,
            expectedRevision: reopenedToken.revision, loadToken: reopenedToken.loadToken, mutationId: 'select-after-restart',
        });
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('First swipe.');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo).toBe('Memo A');
        expect(lorebooks.readEntries([entryB])).toEqual([]);

        multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).revision,
            mutationId: 'manual-memo', operations: [{ type: 'set', path: 'currentMemo', value: 'Edited by hand' }],
        });
        expect(() => chats.selectMessageVariant({
            chatId: chat.chatId, messageId, variantId: variantB,
            expectedRevision: afterRestart.revision, loadToken: afterRestart.loadToken, mutationId: 'select-conflict',
        })).toThrow(expect.objectContaining({ code: 'VARIANT_EFFECT_CONFLICT' }));
        expect(chats.getChat(chat.chatId).messages[0].mes).toBe('First swipe.');
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo).toBe('Edited by hand');
    });

    test('records keyword activation on the selected variant during post-turn', () => {
        const book = lorebooks.replaceBook('NPCs', {
            entries: { 0: { uid: 0, key: ['Mira'], comment: 'Mira', content: 'Ferry keeper.', extensions: { rpgCategory: 'NPC' } } },
        }, { scopeId: chat.chatId });
        const miraId = book.data.entries[0].extensions.multihogStableId;
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'queue-keyword-variant', userMessage: { name: 'Player', is_user: true, mes: 'Call to Mira.' },
        });
        const prePrompt = multihog.claimNextJob();
        multihog.completeJob({ jobId: prePrompt.id, leaseToken: prePrompt.leaseToken, output: { promptReady: true } });
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({
            runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-keyword-variant', payload: { name: 'Narrator', is_user: false, mes: 'Mira waves from the ford.' },
        });
        new GenerationCoordinator(multihog, { chats, lore: lorebooks }).runOnce();
        const variantId = multihog.getGenerationRun(queued.runId).selectedVariantId;
        const stored = effectRow(chats.database, variantId);
        expect(stored.effect.lore.scopeFields.keywordActivatedKeys.after.value).toEqual([miraId]);
        expect(lorebooks.getScopeState(chat.chatId).value.keywordActivatedKeys).toEqual([miraId]);
    });

    test('historical edits without a captured provider fail closed before changing state', () => {
        const first = chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'append-first',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'First.' } }],
        });
        const firstId = chats.getChat(chat.chatId).messages[0].message_id;
        const firstVariantId = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(firstId).variant_id;
        commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Derived from first', {
            variantId: firstVariantId, mutationId: 'first-effect', revision: 0,
        });
        const second = chats.commitChat({
            chatId: chat.chatId, expectedRevision: first.revision, loadToken: first.loadToken,
            mutationId: 'append-second',
            operations: [{ type: 'message.append', payload: { name: 'Player', mes: 'Second.' } }],
        });
        const messages = chats.getChat(chat.chatId).messages;
        const attempt = (mutationId, operations) => chats.commitChat({
            chatId: chat.chatId, expectedRevision: second.revision, loadToken: second.loadToken,
            mutationId, operations,
        });
        const unsafe = [
            ['edit-first', [{ type: 'message.replace', messageId: firstId, payload: { name: 'Narrator', mes: 'Changed.' } }]],
            ['delete-first', [{ type: 'message.delete', messageId: firstId }]],
            ['reorder', [{ type: 'messages.reorder', messageIds: messages.map(row => row.message_id).reverse() }]],
            ['snapshot-edit', [{ type: 'snapshot.replace', messages: [
                { ...messages[0], mes: 'Changed.' }, messages[1],
            ] }]],
            ['snapshot-remove-first', [{ type: 'snapshot.replace', messages: [messages[1]] }]],
        ];
        for (const [mutationId, operations] of unsafe) {
            expect(() => attempt(mutationId, operations))
                .toThrow(expect.objectContaining({ code: 'REBUILD_PROFILE_REQUIRED' }));
        }
        expect(chats.getChat(chat.chatId).messages).toEqual(messages);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toBe('Derived from first');
    });

    test('deleting the latest message reverses its effects atomically, including snapshot omission', () => {
        const first = chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'append-tail-a',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'First.' } }],
        });
        const firstMessage = chats.getChat(chat.chatId).messages[0];
        const firstVariantId = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(firstMessage.message_id).variant_id;
        commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'First memo', {
            variantId: firstVariantId, mutationId: 'tail-first-effect', revision: 0,
        });
        const second = chats.commitChat({
            chatId: chat.chatId, expectedRevision: first.revision, loadToken: first.loadToken,
            mutationId: 'append-tail-b',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'Second.' } }],
        });
        const secondMessage = chats.getChat(chat.chatId).messages[1];
        const secondVariantId = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(secondMessage.message_id).variant_id;
        commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Second memo', {
            variantId: secondVariantId, mutationId: 'tail-second-effect', revision: 1,
        });

        chats.testHooks.beforeCommit = () => { throw new Error('injected failure'); };
        expect(() => chats.commitChat({
            chatId: chat.chatId, expectedRevision: second.revision, loadToken: second.loadToken,
            mutationId: 'delete-tail-failed', operations: [{ type: 'message.delete', messageId: secondMessage.message_id }],
        })).toThrow('injected failure');
        delete chats.testHooks.beforeCommit;
        expect(chats.getChat(chat.chatId).messages).toHaveLength(2);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toBe('Second memo');

        const removed = chats.commitChat({
            chatId: chat.chatId, expectedRevision: second.revision, loadToken: second.loadToken,
            mutationId: 'delete-tail', operations: [{ type: 'message.delete', messageId: secondMessage.message_id }],
        });
        expect(removed.componentRevisions.tracker).toBe(3);
        expect(chats.getChat(chat.chatId).messages).toEqual([firstMessage]);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toBe('First memo');
        expect(chats.commitChat({
            chatId: chat.chatId, expectedRevision: removed.revision, loadToken: removed.loadToken,
            mutationId: 'snapshot-remove-tail',
            operations: [{ type: 'snapshot.replace', messages: [], allowClear: true }],
        }).componentRevisions.tracker).toBe(4);
        expect(chats.getChat(chat.chatId).messages).toEqual([]);
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo)
            .toBeUndefined();
    });

    test('rejects effect writes from an unselected or foreign variant before changing state', () => {
        const appended = chats.commitChat({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'append-owner-test',
            operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'First.' } }],
        });
        const messageId = chats.getChat(chat.chatId).messages[0].message_id;
        const oldVariant = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(messageId).variant_id;
        const replaced = chats.commitChat({
            chatId: chat.chatId, expectedRevision: appended.revision, loadToken: appended.loadToken,
            mutationId: 'replace-owner-test',
            operations: [{ type: 'message.replace', messageId, payload: { name: 'Narrator', mes: 'Second.' } }],
        });
        const selectedVariant = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(messageId).variant_id;
        expect(selectedVariant).not.toBe(oldVariant);
        const other = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Other', messages: [
            { name: 'Narrator', mes: 'Foreign.' },
        ], mutationId: 'other-chat' });
        const foreignMessage = chats.getChat(other.chatId).messages[0].message_id;
        const foreignVariant = chats.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
            .get(foreignMessage).variant_id;

        for (const variantId of [oldVariant, foreignVariant]) {
            expect(() => commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Should not land', {
                variantId, mutationId: `wrong-component:${variantId}`, revision: 0,
            })).toThrow(expect.objectContaining({ code: 'VARIANT_TARGET_CONFLICT' }));
            expect(() => lorebooks.saveScopeState({
                scopeId: chat.chatId, chatId: chat.chatId, variantId,
                mutationId: `wrong-lore:${variantId}`, expectedRevision: lorebooks.getScopeState(chat.chatId).revision,
                state: { keywordActivatedKeys: ['NPC:999'] },
            })).toThrow(expect.objectContaining({ code: 'VARIANT_TARGET_CONFLICT' }));
        }
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).revision).toBe(0);
        expect(lorebooks.getScopeState(chat.chatId).value.keywordActivatedKeys).toBeUndefined();
        expect(chats.getChat(chat.chatId).revision).toBe(replaced.revision);
        expect(commitField(MULTIHOG_COMPONENTS.TRACKER, 'currentMemo', 'Selected', {
            variantId: selectedVariant, mutationId: 'selected-component', revision: 0,
        }).value.currentMemo).toBe('Selected');
    });

    test('deleting a trailing user message via snapshot after client UI normalization does not rewind or rebuild earlier turns', () => {
        const history = historicalTimeline();
        const messages = chats.getChat(chat.chatId).messages;
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: history.last.revision, loadToken: history.last.loadToken,
            mutationId: 'aborted-tail-turn', userMessage: { name: 'Player', is_user: true, mes: 'Canceled prompt' },
        });
        expect(queued.userMessage).toMatchObject({ message_id: queued.userMessageId, name: 'Player', is_user: true, mes: 'Canceled prompt' });
        multihog.abortGeneration(queued.runId, { expectedRevision: queued.revision, mutationId: 'abort-tail-turn' });

        // Simulate client-side UI normalization on earlier unchanged turns (different send_date,
        // is_system: false, extra.streaming: false, single-swipe arrays, token_count, key order).
        const browserMessages = messages.map(message => ({
            extra: { ...(message.extra || {}), streaming: false, token_count: 42 },
            is_system: false,
            send_date: Number(message.send_date || 0) + 25,
            mes: message.mes,
            name: message.name,
            is_user: Boolean(message.is_user),
            message_id: message.message_id,
            ...(message.is_user ? {} : {
                swipe_id: Number(message.swipe_id ?? 0),
                swipes: Array.isArray(message.swipes) ? message.swipes : [message.mes],
                swipe_info: Array.isArray(message.swipe_info) ? message.swipe_info : [{ extra: {} }],
            }),
        }));
        const committed = chats.commitChat({
            chatId: chat.chatId, expectedRevision: queued.revision, loadToken: queued.loadToken,
            mutationId: 'delete-aborted-tail-snapshot',
            operations: [{ type: 'snapshot.replace', messages: browserMessages }],
        });
        expect(committed.rebuild).toBeNull();
        expect(multihog.getComponent('campaign', chat.chatId, MULTIHOG_COMPONENTS.TRACKER).value.currentMemo).toContain('02:00 PM');
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
    });

    test('an in-flight or failed campaign rebuild can be aborted to cancel remaining jobs and unblock the chat', async () => {
        const history = historicalTimeline();
        const selected = chats.selectMessageVariant({
            chatId: chat.chatId, messageId: history.messageId, variantId: history.incoming,
            expectedRevision: history.last.revision, loadToken: history.last.loadToken, mutationId: 'abortable-rebuild',
        });
        expect(selected.rebuild.required).toBe(true);
        let dispatched;
        let release;
        const started = new Promise(resolve => { dispatched = resolve; });
        const blocked = new Promise(resolve => { release = resolve; });
        const coordinator = new GenerationCoordinator(multihog, {
            chats, lore: lorebooks, directories, readSecret: () => '',
            provider: {
                async *dispatch(request) {
                    dispatched(request);
                    await blocked;
                    yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
                    yield { type: 'done' };
                },
            },
        });
        coordinator.runOnce();
        const request = await started;
        try {
            const aborted = coordinator.abortGeneration(selected.rebuild.runId, {
                expectedRevision: selected.revision, mutationId: 'stop-rebuild-run',
            });
            expect(aborted.aborted).toBe(true);
            expect(aborted.run.status).toBe('aborted');
            expect(request.signal.aborted).toBe(true);
            expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
            expect(multihog.getActiveGenerationRun(chat.chatId)).toBeNull();
        } finally { release(); }
        await coordinator.waitForIdle();
    });
});
