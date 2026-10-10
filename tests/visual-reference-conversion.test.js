import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { inspectVisualReferenceConversion, convertVisualReferences, visualConversionManifest } from '../src/multihog/visual-reference-conversion.js';
import { recordComponentEffect } from '../src/multihog/variant-effects.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('verified SQLite visual-reference conversion', () => {
    let root, app, chats, lore, repository, chat, directories;
    const hash = text => crypto.createHash('sha256').update(text).digest('hex');
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-conversion-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repository = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Images', mutationId: 'chat',
            messages: [{ is_user: false, mes: 'A reply' }] });
        repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'player', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera', bio: 'Captain' } }] });
    });
    afterEach(() => { repository?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(root, { recursive: true, force: true }); });
    function legacy(value) {
        const payload = JSON.stringify(value);
        repository.database.prepare("INSERT INTO multihog_components VALUES ('campaign', ?, 'visual', 7, ?, ?, 'fixture', 1)")
            .run(chat.chatId, payload, hash(payload));
    }
    function manifest() {
        return visualConversionManifest(inspectVisualReferenceConversion(repository));
    }
    const convert = (expectedDocuments = manifest()) => convertVisualReferences(repository, { mutationId: 'conversion', expectedDocuments });
    test('dry inspection allocates nothing and never exposes image URLs in its summary', () => {
        legacy({ customPortraits: { Sera: 'https://example.invalid/sera.png', Missing: 'https://example.invalid/missing.png' } });
        const before = repository.database.prepare('SELECT total_changes() n').get().n;
        const result = inspectVisualReferenceConversion(repository);
        expect(result.summary).toEqual({ documents: 1, references: 2, resolved: 1, unassigned: 1, historicalEffectSets: 0 });
        expect(JSON.stringify(result.summary)).not.toContain('example.invalid');
        expect(repository.database.prepare('SELECT total_changes() n').get().n).toBe(before);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
    });
    test('converts uniquely owned references and retains unmatched bytes with no competing name map', () => {
        legacy({ customPortraits: { Sera: 'data:image/png;base64,AQID', Missing: 'data:image/png;base64,AQID' }, sceneSetting: 'preserved' });
        const expected = manifest();
        expect(convert(expected)).toMatchObject({ convertedDocuments: 1, assignedReferences: 1, unassignedReferences: 1 });
        const stored = repository.getStoredComponent('campaign', chat.chatId, 'visual');
        expect(stored.revision).toBe(8);
        expect(stored.value.customPortraits).toBeUndefined();
        expect(stored.value.sceneSetting).toBe('preserved');
        const [subjectId, reference] = Object.entries(stored.value.visualReferences)[0];
        expect(subjectId).toMatch(/^[a-f0-9-]{36}$/);
        expect(Object.values(stored.value.unassignedVisualReferences)).toEqual([
            { field: 'customPortraits', label: 'Missing', reference, reason: 'VISUAL_SUBJECT_UNAVAILABLE' },
        ]);
        expect([...repository.images.media(reference.split('/').pop()).content]).toEqual([1, 2, 3]);
        expect(repository.getComponent('campaign', chat.chatId, 'visual').value.customPortraits).toEqual({ sera: reference });
        expect(convert(expected).convertedDocuments).toBe(1);
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(8);
        expect(inspectVisualReferenceConversion(repository).summary.documents).toBe(0);
    });
    test('stale inspection rolls back without allocating subjects, media or receipts', () => {
        legacy({ customPortraits: { Sera: 'data:image/png;base64,AQID' } });
        const expected = manifest(); expected[0].revision++;
        expect(() => convert(expected)).toThrow(expect.objectContaining({ code: 'VISUAL_CONVERSION_CONFLICT' }));
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(7);
    });
    test('recycle-bin chats retain converted identity and references without opening normal writes', () => {
        legacy({ customPortraits: { Sera: 'data:image/png;base64,AQID' } });
        chats.deleteChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, mutationId: 'recycle' });
        const expected = manifest();
        expect(convert(expected)).toMatchObject({ convertedDocuments: 1, assignedReferences: 1 });
        const row = repository.database.prepare("SELECT payload FROM multihog_components WHERE scope_id=? AND component_name='visual'").get(chat.chatId);
        const stored = JSON.parse(row.payload);
        expect(Object.keys(stored.visualReferences)).toHaveLength(1);
        expect(stored.customPortraits).toBeUndefined();
        expect(() => repository.getComponent('campaign', chat.chatId, 'visual')).toThrow(expect.objectContaining({ code: 'CHAT_NOT_FOUND' }));
    });
    test('injected failure rolls back converted payload, subjects and managed bytes together', () => {
        legacy({ customPortraits: { Sera: 'data:image/png;base64,AQID' } });
        const expected = manifest();
        repository.testHooks.beforeCommit = () => { throw new Error('conversion fault'); };
        expect(() => convert(expected)).toThrow('conversion fault');
        delete repository.testHooks.beforeCommit;
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(0);
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(7);
        expect(convert(expected).convertedDocuments).toBe(1);
    });
    test('changing the source without a visual revision invalidates the inspected manifest', () => {
        legacy({ customPortraits: { Sera: 'https://example.invalid/one.png' } });
        const expected = manifest();
        repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1,
            mutationId: 'changed-source', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera', bio: 'Different source' } }] });
        expect(() => convert(expected)).toThrow(expect.objectContaining({ code: 'VISUAL_CONVERSION_CONFLICT' }));
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(7);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
    });
    test('corrupt source components cannot establish image ownership', () => {
        legacy({ customPortraits: { Sera: 'https://example.invalid/one.png' } });
        repository.database.prepare("UPDATE multihog_components SET checksum=? WHERE scope_id=? AND component_name='tracker'")
            .run('0'.repeat(64), chat.chatId);
        expect(() => inspectVisualReferenceConversion(repository)).toThrow(expect.objectContaining({ code: 'COMPONENT_CORRUPT', status: 503 }));
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
    });
    test('aliases resolving to the same source retain both references unassigned rather than choosing one', () => {
        legacy({ customPortraits: { Sera: 'https://example.invalid/one.png', SERA: 'https://example.invalid/two.png' } });
        expect(convert()).toMatchObject({ assignedReferences: 0, unassignedReferences: 2 });
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').value.visualReferences).toEqual({});
        expect(Object.values(repository.getStoredComponent('campaign', chat.chatId, 'visual').value.unassignedVisualReferences)
            .map(record => record.reference).sort()).toEqual(['https://example.invalid/one.png', 'https://example.invalid/two.png']);
    });
    test('historical name-based effects are not guessed from current labels or discarded', () => {
        legacy({ customPortraits: { Sera: 'https://example.invalid/one.png' } });
        const message = chats.getChat(chat.chatId).messages[0];
        const variantId = chats.listMessageVariants({ chatId: chat.chatId, messageId: message.message_id }).selectedVariantId;
        repository.database.exec('BEGIN IMMEDIATE');
        recordComponentEffect(repository.database, { chatId: chat.chatId, variantId, component: 'visual',
            before: {}, after: { customPortraits: { Sera: 'https://example.invalid/one.png' } }, paths: ['customPortraits'], now: Date.now() });
        repository.database.exec('COMMIT');
        expect(() => convert()).toThrow(expect.objectContaining({ code: 'VISUAL_HISTORY_CONVERSION_REQUIRED' }));
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(7);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_variant_effect_sets').get().n).toBe(1);
    });
    test('the standalone command is dry-run by default and rejects missing confirmation before opening a writer', () => {
        legacy({ customPortraits: { Sera: 'https://example.invalid/private-image.png' } });
        const script = path.resolve('../scripts/convert-visual-references.js');
        const dry = spawnSync(process.execPath, [script, root], { encoding: 'utf8' });
        expect(dry.status).toBe(0);
        expect(JSON.parse(dry.stdout)).toMatchObject({ mode: 'dry-run', references: 1, resolved: 1 });
        expect(dry.stdout).not.toContain('private-image');
        const rejected = spawnSync(process.execPath, [script, root, '--execute'], { encoding: 'utf8' });
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain('Execution requires --confirm');
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(7);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
    });
    function reassignment(overrides = {}) {
        const visual = repository.getStoredComponent('campaign', chat.chatId, 'visual');
        const subject = chats.resolveVisualSubject({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, selector: { kind: 'player' }, mutationId: 'review-subject' }).subject;
        return { chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: visual.revision,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum },
            unassignedId: Object.keys(visual.value.unassignedVisualReferences)[0], mutationId: 'reassign', ...overrides };
    }
    test('explicit review atomically reassigns one retained record and retries idempotently', () => {
        legacy({ customPortraits: { Missing: 'data:image/png;base64,AQID' } }); convert();
        const request = reassignment();
        const original = repository.getStoredComponent('campaign', chat.chatId, 'visual');
        const result = repository.reassignVisualReference(request);
        expect(result.revision).toBe(9);
        expect(result.value.visualReferences).toEqual({ [request.target.subjectId]: Object.values(original.value.unassignedVisualReferences)[0].reference });
        expect(result.value.unassignedVisualReferences).toEqual({});
        expect(repository.reassignVisualReference(request)).toEqual(result);
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual').revision).toBe(9);
        expect(repository.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(1);
    });
    test('reassignment failure preserves both owner and retained record and cannot accept a browser replacement URL', () => {
        legacy({ customPortraits: { Missing: 'data:image/png;base64,AQID' } }); convert();
        const request = reassignment();
        const original = repository.getStoredComponent('campaign', chat.chatId, 'visual');
        expect(() => repository.reassignVisualReference({ ...request, reference: 'https://example.invalid/forged.png' }))
            .toThrow(expect.objectContaining({ status: 428 }));
        expect(() => repository.reassignVisualReference({ ...request, expectedVisualRevision: 9, mutationId: 'stale-review' }))
            .toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => repository.reassignVisualReference({ ...request, unassignedId: crypto.randomUUID(), mutationId: 'missing-review' }))
            .toThrow(expect.objectContaining({ code: 'UNASSIGNED_IMAGE_NOT_FOUND' }));
        repository.testHooks.beforeCommit = () => { throw new Error('review failure'); };
        expect(() => repository.reassignVisualReference(request)).toThrow('review failure');
        delete repository.testHooks.beforeCommit;
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual')).toEqual(original);
        repository.testHooks.afterCommit = () => { throw new Error('review acknowledgement lost'); };
        expect(() => repository.reassignVisualReference(request)).toThrow('review acknowledgement lost');
        delete repository.testHooks.afterCommit;
        expect(repository.reassignVisualReference(request).revision).toBe(9);
    });
    test('reassignment cannot overwrite an existing image or attach a foreign subject', () => {
        legacy({ customPortraits: { Missing: 'https://example.invalid/retained.png' } }); convert();
        const request = reassignment();
        repository.commitVisualReference({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 8,
            target: request.target, reference: 'https://example.invalid/current.png', mutationId: 'pictured' });
        expect(() => repository.reassignVisualReference({ ...request, expectedVisualRevision: 9 }))
            .toThrow(expect.objectContaining({ code: 'VISUAL_REFERENCE_EXISTS' }));
        expect(() => repository.reassignVisualReference({ ...request, expectedVisualRevision: 9,
            target: { subjectId: crypto.randomUUID(), subjectChecksum: 'a'.repeat(64) }, mutationId: 'foreign-subject' }))
            .toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        const value = repository.getStoredComponent('campaign', chat.chatId, 'visual').value;
        expect(value.visualReferences[request.target.subjectId]).toBe('https://example.invalid/current.png');
        expect(Object.keys(value.unassignedVisualReferences)).toEqual([request.unassignedId]);
    });
    test('reassignment rejects a changed source without consuming the retained image', () => {
        legacy({ customPortraits: { Missing: 'https://example.invalid/retained.png' } }); convert();
        const request = reassignment();
        repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1,
            mutationId: 'new-player-source', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera', bio: 'Changed appearance' } }] });
        expect(() => repository.reassignVisualReference(request)).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_CONFLICT' }));
        const value = repository.getStoredComponent('campaign', chat.chatId, 'visual').value;
        expect(value.visualReferences).toEqual({});
        expect(Object.keys(value.unassignedVisualReferences)).toEqual([request.unassignedId]);
    });
    test('acknowledged reassignment survives corrupted-primary recovery with its receipt and source removal', async () => {
        legacy({ customPortraits: { Missing: 'data:image/png;base64,AQID' } }); convert();
        const request = reassignment();
        await maintainRecoveryBases(chats);
        const result = repository.reassignVisualReference(request);
        repository.close(); chats.close(); lore.close(); app.close();
        repository = chats = lore = app = null;
        fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'damaged disposable reviewed image');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repository = new MultihogRepository(root);
        expect(repository.reassignVisualReference(request)).toEqual(result);
        const value = repository.getStoredComponent('campaign', chat.chatId, 'visual').value;
        expect(value.unassignedVisualReferences).toEqual({});
        expect(value.visualReferences).toEqual({ [request.target.subjectId]: result.reference });
        expect([...repository.images.media(result.reference.split('/').pop()).content]).toEqual([1, 2, 3]);
    });
    test('a verified base and redo recover every acknowledged converted reference and unmatched image', async () => {
        legacy({ customPortraits: { Sera: 'data:image/png;base64,AQID', Missing: 'data:image/png;base64,BAUG' } });
        await maintainRecoveryBases(chats);
        const expected = manifest();
        repository.testHooks.afterCommit = () => { throw new Error('lost conversion acknowledgement'); };
        expect(() => convert(expected)).toThrow('lost conversion acknowledgement');
        delete repository.testHooks.afterCommit;
        const result = convert(expected);
        const stored = repository.getStoredComponent('campaign', chat.chatId, 'visual');
        repository.close(); chats.close(); lore.close(); app.close();
        repository = chats = lore = app = null;
        fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'damaged disposable conversion database');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repository = new MultihogRepository(root);
        expect(repository.getStoredComponent('campaign', chat.chatId, 'visual')).toEqual(stored);
        expect(convert(expected)).toEqual(result);
        const references = [...Object.values(stored.value.visualReferences), ...Object.values(stored.value.unassignedVisualReferences).map(record => record.reference)];
        expect(references.map(reference => [...repository.images.media(reference.split('/').pop()).content])).toEqual([[1, 2, 3], [4, 5, 6]]);
        expect(repository.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
});
