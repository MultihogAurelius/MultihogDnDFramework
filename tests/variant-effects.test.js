import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MULTIHOG_COMPONENTS } from '../public/scripts/multihog/schema-registry.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { MultihogRepository } from '../src/multihog/repository.js';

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
    const row = database.prepare(`SELECT effect_json, checksum, raw_bytes FROM multihog_variant_effect_sets
        WHERE variant_id = ?`).get(variantId);
    const text = Buffer.from(row.effect_json).toString('utf8');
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

    test('swaps tracker, map, scheduler, and lore with the latest swipe, or fails closed', () => {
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
            state: { ...scopeA.value, keywordActivatedKeys: [entryA] },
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

        for (const variantId of [variantA, variantB]) {
            const stored = effectRow(chats.database, variantId);
            expect(stored.checksum).toBe(crypto.createHash('sha256').update(stored.text).digest('hex'));
            expect(stored.rawBytes).toBe(Buffer.byteLength(stored.text));
            expect(stored.effect.components.scheduler.fields.routerLastRunChatLength.before).toEqual({ present: false });
        }
        expect(effectRow(chats.database, variantA).effect.components.tracker.fields.currentMemo.before).toEqual({ present: false });
        expect(effectRow(chats.database, variantB).effect.components.tracker.fields.currentMemo.before.value).toBe('Memo A');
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
        expect(lorebooks.readEntries([entryA])[0].entry.content).toBe('Alpha.');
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
});
