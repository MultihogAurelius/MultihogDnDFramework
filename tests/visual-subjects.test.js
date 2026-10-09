import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { readVisualSubject } from '../src/multihog/visual-subjects.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('immutable campaign visual subjects', () => {
    let directories, app, chats, lore, multihog, chat;
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-subjects-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'game-master', name: 'Visual campaign', mutationId: 'create-chat' });
    });
    afterEach(() => {
        multihog?.close(); chats?.close(); lore?.close(); app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });
    const image = { content: Buffer.from([1, 2, 3]), contentType: 'image/png', model: 'flux' };
    function resolve(selector, mutationId = 'resolve-subject') {
        return chats.resolveVisualSubject({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken, selector, mutationId });
    }
    function seedNpc(label = 'Sera', book = 'NPCs') {
        return lore.commitEntries({ scopeId: chat.chatId, mutationId: `seed-${book}-${label}`, operations: [{ op: 'create', book, category: 'NPC',
            label, content: '[CORE]Captain[/CORE]', keys: [label, 'Captain Venn'] }] }).created[0].id;
    }
    function queue(subject) {
        return multihog.images.queue({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, prompt: 'A captain portrait', mutationId: 'image-start' });
    }
    function finish(job) { return multihog.images.complete({ jobId: job.id, leaseToken: job.leaseToken, image }); }

    test('player UUID is stable across requests and independent of display names and chat titles', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'pc',
            operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Cormac', bio: 'Water mage' } }] });
        const first = resolve({ kind: 'player' });
        expect(resolve({ kind: 'player' })).toEqual(first);
        expect(resolve({ kind: 'character', label: 'Cormac' }, 'pc-label').subject.id).toBe(first.subject.id);
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 1, mutationId: 'pc-rename',
            operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Cormac Riverborn', bio: 'Water mage' } }] });
        const current = readVisualSubject(multihog.database, chat.chatId, first.subject.id);
        expect(current).toMatchObject({ id: first.subject.id, label: 'Cormac Riverborn', checksum: first.subject.checksum });
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(1);
    });

    test('memo roster actors receive stable UUIDs without trusting browser descriptions', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'memo',
            operations: [{ type: 'set', path: 'currentMemo', value: '[CHARACTER]\nName: Cormac\n[/CHARACTER]\n[PARTY]\nSera: 10/12 HP\n[/PARTY]' }] });
        const actor = resolve({ kind: 'character', label: 'Sera' });
        expect(actor.subject).toMatchObject({ kind: 'memo', category: 'ACTOR', label: 'Sera' });
        expect(readVisualSubject(multihog.database, chat.chatId, actor.subject.id).content).toContain('Sera: 10/12 HP');
        expect(resolve({ kind: 'character', label: 'Sera' }, 'again').subject.id).toBe(actor.subject.id);
        expect(resolve({ kind: 'character', label: 'Cormac' }, 'memo-pc').subject.kind).toBe('player');
        expect(resolve({ kind: 'character', label: 'Cormac (Fighter)' }, 'display-pc').subject.kind).toBe('player');
        expect(() => resolve({ kind: 'character', label: 'Unknown' }, 'unknown')).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        expect(() => resolve({ kind: 'character', label: 'Sera', content: 'Forged' }, 'forged')).toThrow(expect.objectContaining({ code: 'INVALID_VISUAL_SUBJECT' }));
    });

    test('scoped compact IDs and unambiguous aliases resolve one immutable subject', () => {
        const id = seedNpc();
        const first = resolve({ kind: 'npc', entryId: id });
        expect(resolve({ kind: 'npc', label: 'Captain Venn' }, 'alias').subject.id).toBe(first.subject.id);
        expect(first.subject).toMatchObject({ entryId: id, field: 'customPortraits', key: 'sera' });
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Other', mutationId: 'other-chat' });
        expect(() => readVisualSubject(multihog.database, other.chatId, first.subject.id)).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        expect(() => chats.resolveVisualSubject({ chatId: other.chatId, expectedRevision: other.revision, loadToken: other.loadToken,
            selector: { kind: 'npc', entryId: id }, mutationId: 'foreign-subject' })).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        seedNpc('Sera', 'Other NPCs');
        expect(() => resolve({ kind: 'npc', label: 'Sera' }, 'ambiguous')).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_AMBIGUOUS' }));
    });

    test('subject registration is token-bound, atomic and survives repository restart', () => {
        const id = seedNpc();
        expect(() => chats.resolveVisualSubject({ chatId: chat.chatId, expectedRevision: chat.revision, selector: { kind: 'npc', entryId: id }, mutationId: 'no-token' })).toThrow();
        chats.testHooks.beforeCommit = () => { throw new Error('Injected registry failure'); };
        expect(() => resolve({ kind: 'npc', entryId: id })).toThrow('Injected registry failure');
        chats.testHooks.beforeCommit = undefined;
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
        const first = resolve({ kind: 'npc', entryId: id });
        multihog.close(); chats.close(); lore.close(); app.close();
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
        expect(resolve({ kind: 'npc', entryId: id })).toEqual(first);
        expect(readVisualSubject(multihog.database, chat.chatId, first.subject.id).entryId).toBe(id);
    });

    test('queued images follow the immutable NPC through rename rather than the old display key', () => {
        const id = seedNpc();
        const subject = resolve({ kind: 'npc', entryId: id }).subject;
        queue(subject); const job = multihog.images.claim();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'rename-npc', operations: [{ op: 'patch', id, label: 'Serena' }] });
        const result = finish(job);
        expect(result).toMatchObject({ status: 'succeeded', output: { applied: true } });
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customPortraits).toEqual({ serena: result.output.reference });
        expect(readVisualSubject(multihog.database, chat.chatId, subject.id).label).toBe('Serena');
    });

    test('changed or deleted subjects retain late media for review and never attach it elsewhere', () => {
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        queue(subject); const job = multihog.images.claim();
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'change-body', operations: [{ op: 'replace', id, content: '[CORE]Different appearance[/CORE]' }] });
        expect(finish(job)).toMatchObject({ status: 'failed', error: { code: 'IMAGE_SUBJECT_CONFLICT' }, output: { applied: false } });
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
        expect(() => multihog.images.queue({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, prompt: 'Old appearance', mutationId: 'stale-subject' }))
            .toThrow(expect.objectContaining({ code: 'IMAGE_SUBJECT_CONFLICT' }));
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'delete-npc', operations: [{ op: 'delete', id }] });
        seedNpc('Sera', 'Replacement NPCs');
        expect(() => readVisualSubject(multihog.database, chat.chatId, subject.id)).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
    });

    test('location breadcrumbs remain display metadata and compact entry identity owns scene art', () => {
        const id = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'location', operations: [{ op: 'create', book: 'Locations', category: 'LOC',
            label: 'Malarkey :: Old Ward', content: 'Rainy stone streets.', keys: ['Old Ward'] }] }).created[0].id;
        const subject = resolve({ kind: 'location', entryId: id }).subject;
        expect(subject).toMatchObject({ entryId: id, field: 'customLocationImages', key: 'Malarkey :: Old Ward' });
        expect(resolve({ kind: 'location', label: 'Old Ward' }, 'location-alias').subject.id).toBe(subject.id);
        queue(subject); const result = finish(multihog.images.claim());
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customLocationImages['Malarkey :: Old Ward']).toBe(result.output.reference);
    });

    test('corruption recovery replays acknowledged subject identity and image attachment together', async () => {
        await maintainRecoveryBases(app);
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        queue(subject); const completed = finish(multihog.images.claim());
        multihog.close(); chats.close(); lore.close(); app.close();
        const file = path.join(directories.root, 'user-state.sqlite3');
        fs.writeFileSync(file, Buffer.from('deliberately damaged fixture database'));
        const recovered = recoverUserStateDatabase(directories);
        expect(recovered.recoveredFrom).toBeTruthy();
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
        expect(readVisualSubject(multihog.database, chat.chatId, subject.id).entryId).toBe(id);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customPortraits.sera).toBe(completed.output.reference);
        expect(Buffer.from(multihog.images.media(completed.output.checksum).content)).toEqual(image.content);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
});
