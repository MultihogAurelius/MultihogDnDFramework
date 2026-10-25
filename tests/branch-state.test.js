import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { readVariantEffect, inheritVariantEffect, writeBranchVariantEffect } from '../src/multihog/variant-effects.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';
import { readVisualSubject } from '../src/multihog/visual-subjects.js';
import { projectVisualReferences } from '../src/multihog/visual-references.js';

describe('historical isolated campaign branches', () => {
    let directories, app, chats, lore, multihog, source, first, second, firstVariant, secondVariant, npcId, futureId;
    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
    }
    function close() { multihog?.close(); multihog = null; chats?.close(); chats = null; lore?.close(); lore = null; app?.close(); app = null; }
    function field(component, key, value, variantId, mutationId) {
        return multihog.commitComponent({ scope: 'campaign', scopeId: source.chatId, component, variantId, mutationId,
            expectedRevision: multihog.getComponent('campaign', source.chatId, component).revision,
            operations: [{ type: 'set', path: key, value }] });
    }
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-branch-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        source = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Source', mutationId: 'source',
            messages: [{ is_user: false, mes: 'Meet NPC:1.', extra: { preserved: true } }, { is_user: false, mes: 'Later developments.' }] });
        [first, second] = chats.getChat(source.chatId).messages;
        firstVariant = chats.listMessageVariants({ chatId: source.chatId, messageId: first.message_id }).selectedVariantId;
        secondVariant = chats.listMessageVariants({ chatId: source.chatId, messageId: second.message_id }).selectedVariantId;
        field('tracker', 'currentMemo', 'First picture.', firstVariant, 'first-memo');
        field('map', 'dungeonReality', { current: 'first' }, firstVariant, 'first-map');
        field('scheduler', 'routerLastRunChatLength', 1, firstVariant, 'first-cadence');
        npcId = lore.commitEntries({ scopeId: source.chatId, chatId: source.chatId, variantId: firstVariant, mutationId: 'first-lore',
            operations: [{ op: 'create', book: 'People', category: 'NPC', label: 'Sera', content: 'First biography.',
                entry: { comment: 'Sera', content: 'First biography.', key: ['Sera'], keysecondary: ['Captain'],
                    customField: 'keep', extensions: { custom: true } } }] }).created[0].id;
        lore.saveScopeState({ scopeId: source.chatId, chatId: source.chatId, variantId: firstVariant, mutationId: 'first-scope',
            expectedRevision: lore.getScopeState(source.chatId).revision, state: { activeRouterKeys: [npcId], campaignBooks: ['People'] } });
        field('tracker', 'npcRelationshipValues', { [npcId]: { friendship: 1 } }, firstVariant, 'first-relationships');
        field('tracker', 'currentMemo', 'Second picture.', secondVariant, 'second-memo');
        field('map', 'dungeonReality', { current: 'second' }, secondVariant, 'second-map');
        field('scheduler', 'routerLastRunChatLength', 2, secondVariant, 'second-cadence');
        futureId = lore.commitEntries({ scopeId: source.chatId, chatId: source.chatId, variantId: secondVariant, mutationId: 'second-lore',
            operations: [{ op: 'replace', id: npcId, content: 'Future biography.' },
                { op: 'create', book: 'People', category: 'NPC', label: 'Future rival', content: 'Not met yet.' }] }).created[0].id;
        lore.saveScopeState({ scopeId: source.chatId, chatId: source.chatId, variantId: secondVariant, mutationId: 'second-scope',
            expectedRevision: lore.getScopeState(source.chatId).revision,
            state: { activeRouterKeys: [npcId, futureId], campaignBooks: ['People'] } });
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    function request(overrides = {}) { return { sourceChatId: source.chatId, throughMessageId: first.message_id,
        targetChatId: crypto.randomUUID(), name: 'Separate timeline', expectedRevision: source.revision,
        loadToken: source.loadToken, mutationId: 'branch', ...overrides }; }
    function sourcePicture() {
        return { chat: chats.getChat(source.chatId), scope: lore.getScopeState(source.chatId), book: lore.getBook('People'),
            bookRevision: lore.getBookRevision('People'),
            components: multihog.database.prepare("SELECT * FROM multihog_components WHERE scope_type = 'campaign' AND scope_id = ? ORDER BY component_name").all(source.chatId),
            effects: [readVariantEffect(multihog.database, firstVariant), readVariantEffect(multihog.database, secondVariant)] };
    }

    test('branches remap immutable Skeleton source books in state and effects without rewriting unrelated counts', () => {
        const sourceId = multihog.inspectSkeletonSources({ chatId: source.chatId }).books[0].id;
        const inspected = multihog.inspectSkeletonSources({ chatId: source.chatId });
        multihog.commitSkeletonSources({ chatId: source.chatId, scopeId: inspected.scopeId, mapRevision: inspected.mapRevision,
            configRevision: inspected.configRevision, inspectionToken: inspected.token, mutationId: 'source-choice', operations: [{ type: 'select', bookIds: [sourceId] }] });
        field('map', 'worldProgressionSkeletonFactions', sourceId, null, 'unchanged-count');
        const effect = readVariantEffect(multihog.database, firstVariant);
        effect.components.map.fields.worldProgressionSkeletonLorebookFilter = { before: { present: false }, after: { present: true, value: [sourceId] } };
        multihog.database.exec('BEGIN IMMEDIATE');
        writeBranchVariantEffect(multihog.database, { variantId: firstVariant, chatId: source.chatId, effect, now: Date.now() });
        multihog.database.exec('COMMIT');
        const before = sourcePicture(), result = chats.branchChat(request());
        expect(sourcePicture()).toEqual(before);
        const view = multihog.inspectSkeletonSources({ chatId: result.chatId }), clonedId = view.books[0].id;
        expect(clonedId).not.toBe(sourceId); expect(view.selectedBookIds).toEqual([clonedId]); expect(view.selectionValid).toBe(true);
        expect(multihog.getComponent('campaign', result.chatId, 'map').value.worldProgressionSkeletonFactions).toBe(sourceId);
        const message = chats.getChat(result.chatId).messages[0], variant = chats.listMessageVariants({ chatId: result.chatId, messageId: message.message_id }).selectedVariantId;
        expect(readVariantEffect(multihog.database, variant).components.map.fields.worldProgressionSkeletonLorebookFilter.after.value).toEqual([clonedId]);
    });
    test('a source choice absent from an older branch baseline rejects atomically instead of retaining a parent book ID', () => {
        lore.commitEntries({ scopeId: source.chatId, chatId: source.chatId, variantId: secondVariant, mutationId: 'future-source-book',
            operations: [{ op: 'create', book: 'Future archive', category: 'LOC', label: 'Future place', content: 'Not known in the first scene.' }] });
        const inspected = multihog.inspectSkeletonSources({ chatId: source.chatId }), id = inspected.books.find(book => book.name === 'Future archive').id;
        multihog.commitSkeletonSources({ chatId: source.chatId, scopeId: inspected.scopeId, mapRevision: inspected.mapRevision,
            configRevision: inspected.configRevision, inspectionToken: inspected.token, mutationId: 'future-source-choice', operations: [{ type: 'select', bookIds: [id] }] });
        const before = sourcePicture(), input = request();
        expect(() => chats.branchChat(input)).toThrow(expect.objectContaining({ code: 'BRANCH_BASELINE_UNAVAILABLE' }));
        expect(sourcePicture()).toEqual(before); expect(lore.getBook('Future archive')).not.toBeNull();
        expect(multihog.database.prepare('SELECT id FROM chats WHERE id = ?').get(input.targetChatId)).toBeUndefined();
    });

    test('earlier branches inherit the chosen picture and cloned IDs without changing the source', () => {
        const before = sourcePicture();
        const result = chats.branchChat(request());
        const targetNpc = result.entryIdMap[npcId];
        expect(sourcePicture()).toEqual(before);
        expect(multihog.getComponent('campaign', result.chatId, 'tracker').value).toMatchObject({
            currentMemo: 'First picture.', npcRelationshipValues: { [targetNpc]: { friendship: 1 } } });
        expect(multihog.getComponent('campaign', result.chatId, 'map').value.dungeonReality).toEqual({ current: 'first' });
        expect(multihog.getComponent('campaign', result.chatId, 'scheduler').value.routerLastRunChatLength).toBe(1);
        expect(lore.getScopeState(result.chatId).value.activeRouterKeys).toEqual([targetNpc]);
        expect(lore.catalog({ scopeId: result.chatId })).toHaveLength(1);
        expect(lore.readEntries([targetNpc])[0].entry).toMatchObject({ content: 'First biography.', customField: 'keep' });
        const targetMessage = chats.getChat(result.chatId).messages[0];
        expect(targetMessage.message_id).not.toBe(first.message_id);
        expect(targetMessage.mes).toBe(`Meet ${targetNpc}.`);
        expect(targetMessage.extra).toEqual({ preserved: true });
        const variant = chats.listMessageVariants({ chatId: result.chatId, messageId: targetMessage.message_id }).selectedVariantId;
        expect(readVariantEffect(multihog.database, variant).lore.entries[targetNpc].after).toMatchObject({
            publicId: targetNpc, id: Number(targetNpc.split(':')[1]), book: result.bookIdMap.People });
        lore.commitEntries({ scopeId: result.chatId, mutationId: 'branch-edit', operations: [{ op: 'replace', id: targetNpc, content: 'Branch-only edit.' }] });
        expect(lore.readEntries([npcId])[0].entry.content).toBe('Future biography.');
        expect(lore.verifySearchIndex()).toBe(true);
    });
    test('branches remap memo actor UUIDs with their bound visual subjects and variant effects', () => {
        field('tracker', 'currentMemo', '[PARTY]\nAsh: 8/10 HP\n[/PARTY]', secondVariant, 'memo-actor-baseline');
        const subject = chats.resolveVisualSubject({ chatId: source.chatId, expectedRevision: source.revision, loadToken: source.loadToken,
            selector: { kind: 'character', label: 'Ash' }, mutationId: 'memo-actor-subject' }).subject;
        multihog.commitVisualReference({ chatId: source.chatId, expectedChatRevision: source.revision, expectedVisualRevision: 0,
            mutationId: 'memo-actor-image', variantId: secondVariant, target: { subjectId: subject.id, subjectChecksum: subject.checksum }, reference: 'https://example.invalid/ash.png' });
        const result = chats.branchChat(request({ throughMessageId: second.message_id }));
        const tracker = multihog.getStoredComponent('campaign', result.chatId, 'tracker');
        const actorId = Object.keys(tracker.value.memoActorBindings)[0];
        expect(actorId).not.toBe(subject.actorId);
        const row = multihog.database.prepare("SELECT id,source_key FROM multihog_visual_subjects WHERE chat_id = ? AND source_kind = 'memo'").get(result.chatId);
        expect(row.source_key).toBe(actorId); expect(row.id).not.toBe(subject.id);
        expect(readVisualSubject(multihog.database, result.chatId, row.id)).toMatchObject({ actorId, label: 'Ash' });
        expect(multihog.getComponent('campaign', result.chatId, 'visual').value.customPortraits.ash).toBe('https://example.invalid/ash.png');
        const message = chats.getChat(result.chatId).messages.at(-1);
        const variantId = chats.listMessageVariants({ chatId: result.chatId, messageId: message.message_id }).selectedVariantId;
        const effect = JSON.stringify(readVariantEffect(multihog.database, variantId));
        expect(effect).toContain(actorId); expect(effect).not.toContain(subject.actorId);
    });

    test('branches clone immutable visual subjects and remap UUID-keyed references and effects together', async () => {
        const subject = chats.resolveVisualSubject({ chatId: source.chatId, expectedRevision: source.revision, loadToken: source.loadToken,
            selector: { kind: 'npc', entryId: npcId }, mutationId: 'source-visual-subject' }).subject;
        const imageReference = 'https://example.invalid/retained-image.png';
        multihog.commitVisualReference({ chatId: source.chatId, expectedChatRevision: source.revision,
            expectedVisualRevision: 0, mutationId: 'visual-baseline', variantId: firstVariant,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, reference: imageReference });
        const before = sourcePicture();
        const contract = request();
        await maintainRecoveryBases(chats);
        chats.testHooks.beforeCommit = () => { throw new Error('visual-branch-fault'); };
        expect(() => chats.branchChat(contract)).toThrow('visual-branch-fault');
        delete chats.testHooks.beforeCommit;
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_visual_subjects WHERE chat_id = ?').get(contract.targetChatId).n).toBe(0);
        expect(sourcePicture()).toEqual(before);
        const result = chats.branchChat(contract);
        const clonedId = result.visualSubjectIdMap[subject.id];
        expect(clonedId).toMatch(/^[a-f0-9-]{36}$/);
        expect(clonedId).not.toBe(subject.id);
        expect(readVisualSubject(multihog.database, result.chatId, clonedId)).toMatchObject({ id: clonedId, entryId: result.entryIdMap[npcId], content: 'First biography.' });
        expect(() => readVisualSubject(multihog.database, result.chatId, subject.id)).toThrow();
        const references = multihog.getStoredComponent('campaign', result.chatId, 'visual').value.visualReferences;
        expect(references).toEqual({ [clonedId]: imageReference });
        const display = projectVisualReferences(multihog.database, result.chatId, references);
        expect(display.byEntryId[result.entryIdMap[npcId]]).toMatchObject({ subjectId: clonedId, reference: imageReference });
        const message = chats.getChat(result.chatId).messages[0];
        const variant = chats.listMessageVariants({ chatId: result.chatId, messageId: message.message_id }).selectedVariantId;
        expect(JSON.stringify(readVariantEffect(multihog.database, variant))).toContain(clonedId);
        expect(JSON.stringify(readVariantEffect(multihog.database, variant))).not.toContain(subject.id);
        expect(sourcePicture()).toEqual(before);
        expect(chats.branchChat(contract).visualSubjectIdMap).toEqual(result.visualSubjectIdMap);
        close(); open();
        expect(readVisualSubject(multihog.database, result.chatId, clonedId).entryId).toBe(result.entryIdMap[npcId]);
        expect(multihog.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'damaged disposable visual branch');
        recoverUserStateDatabase(directories);
        open();
        expect(readVisualSubject(multihog.database, result.chatId, clonedId).entryId).toBe(result.entryIdMap[npcId]);
        expect(multihog.getStoredComponent('campaign', result.chatId, 'visual').value.visualReferences).toEqual({ [clonedId]: imageReference });
        expect(projectVisualReferences(multihog.database, result.chatId,
            multihog.getStoredComponent('campaign', result.chatId, 'visual').value.visualReferences).bySubjectId[clonedId].reference).toBe(imageReference);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('injected failure leaves no partial branch, lore, component or identity reservation', () => {
        const before = sourcePicture();
        const input = request();
        const high = lore.database.prepare("SELECT value FROM lorebook_metadata WHERE key = 'entry-id-high-water'").get();
        chats.testHooks.beforeCommit = () => { throw new Error('branch commit failure'); };
        expect(() => chats.branchChat(input)).toThrow('branch commit failure');
        delete chats.testHooks.beforeCommit;
        expect(sourcePicture()).toEqual(before);
        expect(lore.database.prepare("SELECT value FROM lorebook_metadata WHERE key = 'entry-id-high-water'").get()).toEqual(high);
        expect(lore.listBooks()).toHaveLength(1);
        expect(chats.listChats()).toHaveLength(1);
        const result = chats.branchChat(input);
        expect(chats.branchChat(input).entryIdMap).toEqual(result.entryIdMap);
        expect(chats.listChats()).toHaveLength(2);
    });

    test('conflicting hand edits refuse a historical branch rather than copying future state', () => {
        field('tracker', 'currentMemo', 'Hand edit.', null, 'hand-edit');
        const before = sourcePicture();
        expect(() => chats.branchChat(request())).toThrow(expect.objectContaining({ code: 'VARIANT_EFFECT_CONFLICT' }));
        expect(sourcePicture()).toEqual(before);
        expect(chats.listChats()).toHaveLength(1);
    });

    test('deleted historical entries receive reserved branch IDs and return on a different swipe', () => {
        swipeSource();
        const created = lore.commitEntries({ scopeId: source.chatId, chatId: source.chatId, variantId: secondVariant,
            mutationId: 'swipe-created-npc', operations: [{ op: 'create', book: 'Swipe people', category: 'NPC',
                label: 'Vanishing guide', content: 'Only exists in Beta.' }] }).created[0].id;
        chats.selectMessageVariant({ chatId: source.chatId, messageId: first.message_id, variantId: firstVariant,
            expectedRevision: source.revision, loadToken: source.loadToken, mutationId: 'return-alpha' });
        source = chats.getChat(source.chatId);
        expect(lore.readEntries([created])).toEqual([]);
        const result = chats.branchChat(request());
        const reserved = result.entryIdMap[created];
        expect(reserved).toMatch(/^NPC:\d+$/);
        expect(lore.readEntries([reserved])).toEqual([]);
        const later = lore.commitEntries({ scopeId: source.chatId, mutationId: 'later-npc', operations: [
            { op: 'create', book: 'People', category: 'NPC', label: 'Later arrival', content: 'Later.' },
        ] }).created[0].id;
        expect(Number(later.split(':')[1])).toBeGreaterThan(Number(reserved.split(':')[1]));
        const message = chats.getChat(result.chatId).messages[0];
        const variants = chats.listMessageVariants({ chatId: result.chatId, messageId: message.message_id });
        chats.selectMessageVariant({ chatId: result.chatId, messageId: message.message_id,
            variantId: variants.variants.find(row => row.swipeId === 1).variantId, expectedRevision: 1,
            loadToken: result.loadToken, mutationId: 'restore-branch-guide' });
        expect(lore.readEntries([reserved])[0].entry.content).toBe('Only exists in Beta.');
        expect(lore.readEntries([created])).toEqual([]);
        expect(lore.verifySearchIndex()).toBe(true);
    });

    test('branch book names avoid case-insensitive and sanitized projection collisions', () => {
        const one = chats.branchChat(request({ name: 'Timeline:one', mutationId: 'name-one' }));
        const two = chats.branchChat(request({ name: 'Timelineone', mutationId: 'name-two' }));
        expect(one.bookIdMap.People).toBe('People (Timelineone)');
        expect(two.bookIdMap.People).toBe('People (Timelineone) 2');
        expect(lore.readEntries([one.entryIdMap[npcId]])[0].entry.content).toBe('First biography.');
        expect(lore.readEntries([two.entryIdMap[npcId]])[0].entry.content).toBe('First biography.');
        expect(lore.getBook('People').entries).toBeDefined();
    });

    test('contradictory pre-turn records from an older SQLite build fail closed', () => {
        swipeSource();
        const effect = readVariantEffect(multihog.database, secondVariant);
        effect.components.tracker.fields.currentMemo.before = { present: true, value: 'Alpha state.' };
        multihog.database.exec('BEGIN IMMEDIATE');
        try {
            writeBranchVariantEffect(multihog.database, { chatId: source.chatId, variantId: secondVariant, effect, now: Date.now() });
            multihog.database.exec('COMMIT');
        } catch (error) { multihog.database.exec('ROLLBACK'); throw error; }
        const before = sourcePicture();
        expect(() => chats.branchChat(request())).toThrow(expect.objectContaining({ code: 'BRANCH_BASELINE_UNAVAILABLE' }));
        expect(sourcePicture()).toEqual(before);
    });

    test('an acknowledged branch retry survives later source edits and emits one target lifecycle pair', () => {
        const input = request();
        const result = chats.branchChat(input);
        chats.renameChat({ chatId: source.chatId, name: 'Renamed source', expectedRevision: source.revision,
            loadToken: source.loadToken, mutationId: 'rename-source' });
        expect(chats.branchChat(input).entryIdMap).toEqual(result.entryIdMap);
        const events = multihog.listEvents().filter(event => event.chatId === result.chatId);
        expect(events.filter(event => event.type === 'campaign:changed')).toHaveLength(1);
        expect(events.filter(event => event.type === 'lore:changed')).toHaveLength(1);
        expect(() => chats.branchChat(request({ targetChatId: undefined, mutationId: 'unidentified' })))
            .toThrow(expect.objectContaining({ code: 'TARGET_CHAT_ID_REQUIRED' }));
    });

    test('pruned historical effects and changed boundary text fail closed', () => {
        expect(() => chats.branchChat(request({ branchMessagePayload: { mes: 'Different story.' } })))
            .toThrow(expect.objectContaining({ code: 'BRANCH_VARIANT_CONFLICT' }));
        multihog.database.prepare('UPDATE multihog_variant_effect_sets SET invalidated_at = 1 WHERE variant_id = ?').run(secondVariant);
        expect(() => chats.branchChat(request())).toThrow(expect.objectContaining({ code: 'BRANCH_BASELINE_UNAVAILABLE' }));
        expect(chats.listChats()).toHaveLength(1);
    });

    test('corrupted-primary recovery restores isolated books, remapped effects and source state together', async () => {
        await maintainRecoveryBases(chats);
        const before = sourcePicture();
        const input = request();
        const result = chats.branchChat(input);
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable branch database');
        recoverUserStateDatabase(directories); open();
        expect(sourcePicture()).toEqual(before);
        expect(chats.branchChat(input).entryIdMap).toEqual(result.entryIdMap);
        const targetNpc = result.entryIdMap[npcId];
        expect(lore.readEntries([targetNpc])[0].entry.content).toBe('First biography.');
        expect(lore.getScopeState(result.chatId).value.activeRouterKeys).toEqual([targetNpc]);
        expect(multihog.getComponent('campaign', result.chatId, 'tracker').value.currentMemo).toBe('First picture.');
        expect(chats.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
        expect(chats.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    function swipeSource() {
        source = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Swipe source', mutationId: 'swipe-source',
            messages: [{ is_user: false, mes: 'Alpha', swipe_id: 0, swipes: ['Alpha', 'Beta'] }] });
        first = chats.getChat(source.chatId).messages[0];
        firstVariant = chats.listMessageVariants({ chatId: source.chatId, messageId: first.message_id }).selectedVariantId;
        field('tracker', 'currentMemo', 'Alpha state.', firstVariant, 'alpha-memo');
        const payload = JSON.stringify({ is_user: false, mes: 'Beta', swipe_id: 1, swipes: ['Alpha', 'Beta'] });
        secondVariant = crypto.randomUUID();
        const now = Date.now();
        multihog.database.prepare(`INSERT INTO multihog_message_variants(id, chat_id, message_id, payload_json, checksum, created_at)
            VALUES (?, ?, ?, ?, ?, ?)`).run(secondVariant, source.chatId, first.message_id, payload,
                crypto.createHash('sha256').update(payload).digest('hex'), now);
        multihog.database.prepare('INSERT INTO multihog_variant_slots(message_id, swipe_id, variant_id) VALUES (?, 1, ?)').run(first.message_id, secondVariant);
        multihog.database.prepare('UPDATE multihog_variant_selection SET variant_id = ? WHERE message_id = ?').run(secondVariant, first.message_id);
        inheritVariantEffect(multihog.database, { fromVariantId: firstVariant, toVariantId: secondVariant, chatId: source.chatId, now });
        field('tracker', 'currentMemo', 'Beta state.', secondVariant, 'beta-memo');
        multihog.database.prepare('UPDATE chat_messages SET payload_json = ?, payload_checksum = ?, search_text = ? WHERE message_id = ?')
            .run(payload, crypto.createHash('sha256').update(payload).digest('hex'), 'Beta', first.message_id);
        return { payload };
    }

    test('branching an unselected swipe clones both immutable variants and their independent pictures', () => {
        swipeSource();
        const before = sourcePicture();
        const result = chats.branchChat(request({ throughVariantId: firstVariant }));
        const message = chats.getChat(result.chatId).messages[0];
        expect(message.mes).toBe('Alpha');
        expect(multihog.getComponent('campaign', result.chatId, 'tracker').value.currentMemo).toBe('Alpha state.');
        const variants = chats.listMessageVariants({ chatId: result.chatId, messageId: message.message_id });
        expect(variants.variants).toHaveLength(2);
        expect(variants.variants.map(row => row.variantId)).not.toContain(firstVariant);
        expect(variants.variants.map(row => row.variantId)).not.toContain(secondVariant);
        chats.selectMessageVariant({ chatId: result.chatId, messageId: message.message_id,
            variantId: variants.variants.find(row => row.swipeId === 1).variantId, expectedRevision: 1,
            loadToken: result.loadToken, mutationId: 'select-branch-beta' });
        expect(multihog.getComponent('campaign', result.chatId, 'tracker').value.currentMemo).toBe('Beta state.');
        expect(sourcePicture()).toEqual(before);
    });

    test('a pruned requested swipe branches from the original pre-turn baseline and rebuilds after restart', async () => {
        swipeSource();
        multihog.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: 0, mutationId: 'disable-lore-model', operations: [{ type: 'set', path: 'routerEnabled', value: false }] });
        const profile = multihog.saveGenerationProfile({ name: 'Rebuild', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: {}, expectedRevision: 0, mutationId: 'rebuild-profile' });
        const payload = JSON.stringify(profile);
        multihog.database.prepare('INSERT INTO multihog_rebuild_profiles(chat_id, profile_json, checksum, updated_at) VALUES (?, ?, ?, ?)')
            .run(source.chatId, payload, crypto.createHash('sha256').update(payload).digest('hex'), Date.now());
        multihog.database.prepare('UPDATE multihog_variant_effect_sets SET invalidated_at = 1 WHERE variant_id = ?').run(firstVariant);
        const before = sourcePicture();
        const result = chats.branchChat(request({ throughVariantId: firstVariant }));
        expect(result.rebuild).toMatchObject({ required: true });
        expect(multihog.getComponent('campaign', result.chatId, 'tracker').value.currentMemo).toBeUndefined();
        expect(multihog.getGenerationRun(result.rebuild.runId).mode).toBe('rebuild');
        expect(chats.getChat(result.chatId).messages[0].mes).toBe('Alpha');
        expect(sourcePicture()).toEqual(before);
        expect(() => chats.queueGeneration({ chatId: result.chatId, expectedRevision: 1, loadToken: result.loadToken,
            mutationId: 'too-early', userMessage: { is_user: true, mes: 'Continue' } }))
            .toThrow(expect.objectContaining({ code: 'TURN_BARRIER_PENDING' }));
        close(); open();
        const provider = { async *dispatch() { yield { type: 'delta', text: '[TIME]\nCurrent Time: 03:00 PM, Day 1\n[/TIME]' }; } };
        await new GenerationCoordinator(multihog, { chats, lore, directories, provider, readSecret: () => '' }).waitForIdle();
        expect(multihog.getGenerationRun(result.rebuild.runId).status).toBe('finalized');
        expect(multihog.getJobsStatus({ chatId: result.chatId }).generationReady).toBe(true);
        expect(multihog.getComponent('campaign', result.chatId, 'tracker').value.currentMemo).toContain('03:00 PM');
        expect(sourcePicture()).toEqual(before);
    });
});
