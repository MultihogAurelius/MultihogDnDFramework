import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { inspectVisualSelector, readVisualSubject } from '../src/multihog/visual-subjects.js';
import { applyVisualReference, projectVisualReferences, validateVisualReferences, visualReferenceBase } from '../src/multihog/visual-references.js';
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
            label, fields: { Overview: 'Captain' }, content: '', keys: [label, 'Captain Venn'] }] }).created[0].id;
    }
    function queue(subject) {
        return multihog.images.queue({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, prompt: 'A captain portrait', mutationId: 'image-start' });
    }
    function finish(job) { return multihog.images.complete({ jobId: job.id, leaseToken: job.leaseToken, image }); }

    test('source preflight resolves aliases without allocating IDs or writing recovery state', () => {
        const id = seedNpc();
        const changes = multihog.database.prepare('SELECT total_changes() n').get().n;
        expect(inspectVisualSelector(multihog.database, chat.chatId, { kind: 'npc', label: 'Captain Venn' }))
            .toMatchObject({ sourceKind: 'lore', sourceKey: id, source: { label: 'Sera', entryId: id } });
        expect(() => inspectVisualSelector(multihog.database, chat.chatId, { kind: 'npc', label: 'Missing' }))
            .toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        expect(multihog.database.prepare('SELECT total_changes() n').get().n).toBe(changes);
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_visual_subjects').get().n).toBe(0);
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'rename-after-preflight', operations: [{ op: 'patch', id, label: 'Serena' }] });
        // Registration re-inspects under its own transaction; preflight is not a stale write token.
        expect(resolve({ kind: 'npc', entryId: id }).subject.label).toBe('Serena');
    });

    function canonicalWrite(references, subject, reference) {
        multihog.database.exec('BEGIN IMMEDIATE');
        try { return applyVisualReference(multihog.database, chat.chatId, references,
            { subjectId: subject.id, subjectChecksum: subject.checksum }, reference); }
        finally { multihog.database.exec('ROLLBACK'); }
    }

    test('canonical references retain UUID ownership through rename and category changes', () => {
        const id = seedNpc();
        const subject = resolve({ kind: 'npc', entryId: id }).subject;
        const reference = 'https://example.invalid/captain.png';
        const stored = canonicalWrite({}, subject, reference);
        expect(stored).toEqual({ [subject.id]: reference });
        expect(visualReferenceBase(stored, subject.id)).toEqual({ present: true, value: reference });
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'rename-canonical', operations: [{ op: 'patch', id, label: 'Serena' }] });
        expect(projectVisualReferences(multihog.database, chat.chatId, stored)).toMatchObject({ customPortraits: { serena: reference },
            byEntryId: { [id]: { subjectId: subject.id, label: 'Serena' } } });
        expect(stored).toEqual({ [subject.id]: reference });
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'recategorize-canonical', operations: [{ op: 'patch', id, category: 'LOC' }] });
        const display = projectVisualReferences(multihog.database, chat.chatId, stored);
        expect(display.customPortraits).toEqual({});
        expect(display.customLocationImages).toEqual({ Serena: reference });
        expect(JSON.stringify(display)).not.toContain('[CORE]Captain[/CORE]');
    });

    test('same-label subjects remain distinct, and display views never pick one arbitrarily', () => {
        const firstId = seedNpc('Sera', 'First');
        const secondId = seedNpc('Sera', 'Second');
        const first = resolve({ kind: 'npc', entryId: firstId }, 'first-canonical').subject;
        const second = resolve({ kind: 'npc', entryId: secondId }, 'second-canonical').subject;
        let stored = canonicalWrite({}, first, 'https://example.invalid/first.png');
        const partiallyPictured = projectVisualReferences(multihog.database, chat.chatId, stored);
        expect(partiallyPictured.customPortraits).toEqual({});
        expect(partiallyPictured.byEntryId[firstId].reference).toBe(stored[first.id]);
        expect(partiallyPictured.byEntryId[secondId]).toBeUndefined();
        stored = canonicalWrite(stored, second, 'https://example.invalid/second.png');
        const display = projectVisualReferences(multihog.database, chat.chatId, stored);
        expect(display.byEntryId[firstId].reference).not.toBe(display.byEntryId[secondId].reference);
        expect(display.customPortraits).toEqual({});
        expect(display.ambiguousLabels[0].subjectIds).toEqual([first.id, second.id]);
        expect(canonicalWrite(stored, first, null)).toEqual({ [second.id]: stored[second.id] });
    });

    test('NPC cards display a uniquely matching roster portrait and prefer their own portrait', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'roster',
            operations: [{ type: 'set', path: 'currentMemo', value: '[COMBAT]\nCorvin of the Hedge (Delirious Maniac): 11/22 HP\n[/COMBAT]\n[PARTY]\nGlimmergill (Murloc Rogue): 13/13 HP\n[/PARTY]' }] });
        const bindings = multihog.getComponent('campaign', chat.chatId, 'tracker').value.memoActorBindings;
        const stored = {};
        for (const [actorId, { label }] of Object.entries(bindings)) {
            const subject = resolve({ kind: 'actor', actorId }, `resolve-${actorId}`).subject;
            Object.assign(stored, canonicalWrite(stored, subject, `https://example.invalid/${label.split(' ')[0]}.png`));
        }
        const corvin = seedNpc('Corvin of the Hedge');
        const glimmergill = seedNpc('Glimmergill');
        const project = references => projectVisualReferences(multihog.database, chat.chatId, references).byEntryId;
        expect(project(stored)[corvin].reference).toBe('https://example.invalid/Corvin.png');
        expect(project(stored)[glimmergill].reference).toBe('https://example.invalid/Glimmergill.png');
        const ownPortrait = resolve({ kind: 'npc', entryId: corvin }).subject;
        const direct = canonicalWrite(stored, ownPortrait, 'https://example.invalid/lore.png');
        expect(project(direct)[corvin].reference).toBe('https://example.invalid/lore.png');
        const duplicate = seedNpc('Glimmergill (Scout)', 'Other NPCs');
        expect(project(stored)[glimmergill]).toBeUndefined();
        expect(project(stored)[duplicate]).toBeUndefined();
    });

    test('deleted subjects retain their reference and cannot donate it to a replacement with the same name', () => {
        const id = seedNpc();
        const subject = resolve({ kind: 'npc', entryId: id }).subject;
        const stored = canonicalWrite({}, subject, 'https://example.invalid/retained.png');
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'delete-canonical', operations: [{ op: 'delete', id }] });
        const replacement = seedNpc('Sera', 'Replacement');
        const display = projectVisualReferences(multihog.database, chat.chatId, stored);
        expect(display.unavailableSubjects).toEqual([subject.id]);
        expect(display.bySubjectId[subject.id].reference).toBe(stored[subject.id]);
        expect(display.byEntryId[replacement]).toBeUndefined();
        expect(display.customPortraits).toEqual({});
    });

    test('canonical writes reject labels, foreign subjects, changed sources and credential-bearing URLs', () => {
        const id = seedNpc();
        const subject = resolve({ kind: 'npc', entryId: id }).subject;
        expect(() => applyVisualReference(multihog.database, chat.chatId, {}, subject, null)).toThrow('owning transaction');
        expect(() => validateVisualReferences(multihog.database, chat.chatId, { sera: 'https://example.invalid/image.png' })).toThrow();
        expect(() => projectVisualReferences(multihog.database, 'missing-chat', {})).toThrow(expect.objectContaining({ code: 'CHAT_NOT_FOUND' }));
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Foreign', mutationId: 'other-canonical' });
        expect(() => validateVisualReferences(multihog.database, other.chatId, { [subject.id]: 'https://example.invalid/image.png' })).toThrow();
        expect(() => canonicalWrite({}, subject, 'https://user:secret@example.invalid/image.png')).toThrow(expect.objectContaining({ code: 'SECRET_VALUE_REJECTED' }));
        expect(() => canonicalWrite({}, subject, 'https://example.invalid/image.png?api_key=secret')).toThrow(expect.objectContaining({ code: 'SECRET_VALUE_REJECTED' }));
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'changed-canonical', operations: [{ op: 'replace', id, content: 'New appearance' }] });
        expect(() => canonicalWrite({}, subject, 'https://example.invalid/image.png')).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_CONFLICT' }));
    });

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

    test('memo actor labels can change explicitly without changing actor, subject or portrait identity; undo and redo restore bindings', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'actor-memo',
            operations: [{ type: 'set', path: 'currentMemo', value: '[PARTY]\nSera: 10/12 HP\n[/PARTY]\n[COMBAT]\nSera: 10/12 HP\n[/COMBAT]' }] });
        const subject = resolve({ kind: 'character', label: 'Sera' }).subject;
        expect(subject.actorId).toMatch(/^[0-9a-f-]{36}$/);
        expect(multihog.database.prepare('SELECT source_key FROM multihog_visual_subjects WHERE id = ?').get(subject.id).source_key).toBe(subject.actorId);
        multihog.commitVisualReference({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
            mutationId: 'actor-image', target: { subjectId: subject.id, subjectChecksum: subject.checksum }, reference: 'https://example.invalid/actor.png' });
        const request = { chatId: chat.chatId, actorId: subject.actorId, label: 'Captain Venn', expectedChatRevision: chat.revision,
            expectedTrackerRevision: 1, mutationId: 'actor-rename' };
        multihog.testHooks.beforeCommit = () => { throw new Error('Actor rename rollback'); };
        expect(() => multihog.renameMemoActor(request)).toThrow('Actor rename rollback'); delete multihog.testHooks.beforeCommit;
        expect(readVisualSubject(multihog.database, chat.chatId, subject.id).label).toBe('Sera');
        const renamed = multihog.renameMemoActor(request);
        expect(multihog.renameMemoActor(request)).toEqual(renamed);
        const current = readVisualSubject(multihog.database, chat.chatId, subject.id);
        expect(current).toMatchObject({ id: subject.id, actorId: subject.actorId, label: 'Captain Venn' });
        expect(current.checksum).not.toBe(subject.checksum);
        expect(resolve({ kind: 'actor', actorId: subject.actorId }, 'typed-actor').subject.id).toBe(subject.id);
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.customPortraits['captain venn']).toBe('https://example.invalid/actor.png');
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').value.visualReferencesByActorId[subject.actorId])
            .toMatchObject({ actorId: subject.actorId, subjectId: subject.id, label: 'Captain Venn', available: true,
                reference: 'https://example.invalid/actor.png' });
        expect(() => multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'visual', expectedRevision: 1,
            mutationId: 'forged-actor-projection', operations: [{ type: 'set', path: 'visualReferencesByActorId', value: {} }] }))
            .toThrow(expect.objectContaining({ code: 'VISUAL_REFERENCE_INTENT_REQUIRED' }));
        const undo = multihog.listTrackerHistory(chat.chatId);
        multihog.changeTrackerHistory({ chatId: chat.chatId, expectedRevision: undo.revision, token: undo.token, action: 'undo', mutationId: 'actor-undo' });
        expect(readVisualSubject(multihog.database, chat.chatId, subject.id).label).toBe('Sera');
        const redo = multihog.listTrackerHistory(chat.chatId);
        multihog.changeTrackerHistory({ chatId: chat.chatId, expectedRevision: redo.revision, token: redo.token, action: 'redo', mutationId: 'actor-redo' });
        expect(readVisualSubject(multihog.database, chat.chatId, subject.id).label).toBe('Captain Venn');
        expect(() => multihog.renameMemoActor({ ...request, mutationId: 'stale-rename' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });

    test('actor rename and identity metadata survive recovery from a corrupted primary database', async () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'recover-actor-memo',
            operations: [{ type: 'set', path: 'currentMemo', value: '[PARTY]\nSera: 10/12 HP\n[/PARTY]' }] });
        const subject = resolve({ kind: 'character', label: 'Sera' }).subject;
        await maintainRecoveryBases(chats);
        const request = { chatId: chat.chatId, actorId: subject.actorId, label: 'Captain Venn', expectedChatRevision: chat.revision,
            expectedTrackerRevision: 1, mutationId: 'recover-actor-rename' };
        const response = multihog.renameMemoActor(request);
        multihog.close(); multihog = null; chats.close(); chats = null; lore.close(); lore = null; app.close(); app = null;
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'Damaged disposable actor fixture');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(directories.root); lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); multihog = new MultihogRepository(directories.root);
        expect(readVisualSubject(multihog.database, chat.chatId, subject.id)).toMatchObject({ id: subject.id, actorId: subject.actorId, label: 'Captain Venn' });
        expect(multihog.renameMemoActor(request)).toEqual(response);
        expect(multihog.listTrackerHistory(chat.chatId).history.memoHistory[0]).toContain('Sera: 10/12 HP');
        expect(multihog.database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });

    test('an actor returning after removal receives a new ID; case and section moves keep a live ID', () => {
        const write = (memo, mutationId) => multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: multihog.getStoredComponent('campaign', chat.chatId, 'tracker').revision, mutationId,
            operations: [{ type: 'set', path: 'currentMemo', value: memo }] });
        write('[PARTY]\nSera: 10/12 HP\n[/PARTY]', 'live-actor');
        const original = resolve({ kind: 'character', label: 'Sera' }).subject;
        write('[BENCHED PARTY]\nSERA: 9/12 HP\n[/BENCHED PARTY]', 'bench-actor');
        expect(resolve({ kind: 'actor', actorId: original.actorId }, 'bench-subject').subject.id).toBe(original.id);
        write('[PARTY]\n[/PARTY]', 'remove-actor');
        expect(() => readVisualSubject(multihog.database, chat.chatId, original.id)).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        write('[PARTY]\nSera: 10/12 HP\n[/PARTY]', 'new-namesake');
        expect(resolve({ kind: 'character', label: 'Sera' }, 'new-subject').subject.actorId).not.toBe(original.actorId);
        expect(() => multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 4, mutationId: 'forge',
            operations: [{ type: 'set', path: 'memoActorBindings', value: {} }] })).toThrow(expect.objectContaining({ code: 'MEMO_ACTOR_INTENT_REQUIRED' }));
    });

    test('memo actor / lore NPC names never choose an arbitrary identity', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'namesake-memo',
            operations: [{ type: 'set', path: 'currentMemo', value: '[PARTY]\nSera: 10/12 HP\n[/PARTY]' }] });
        const actorId = Object.keys(multihog.getStoredComponent('campaign', chat.chatId, 'tracker').value.memoActorBindings)[0];
        const npc = seedNpc();
        expect(() => resolve({ kind: 'character', label: 'Sera' })).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_AMBIGUOUS' }));
        expect(resolve({ kind: 'actor', actorId }, 'actor-namesake').subject.kind).toBe('memo');
        expect(resolve({ kind: 'npc', entryId: npc }, 'npc-namesake').subject.kind).toBe('lore');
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

    test('visual writes and image target checks never consume a presentation component view', () => {
        const id = seedNpc();
        const subject = resolve({ kind: 'npc', entryId: id }).subject;
        multihog.getComponent = () => { throw new Error('Presentation must not feed visual persistence'); };
        const result = manual(subject);
        expect(result.reference).toBeTruthy();
        multihog.images.queue({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 1,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, prompt: 'Captain', mutationId: 'stored-image' });
        expect(finish(multihog.images.claim()).status).toBe('succeeded');
        const visual = multihog.getStoredComponent('campaign', chat.chatId, 'visual');
        const cleared = multihog.clearVisualReferences({ chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedVisualRevision: visual.revision, fields: ['customPortraits'], mutationId: 'stored-clear' });
        expect(cleared.value.customPortraits).toEqual({});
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
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'change-body', operations: [{ op: 'setFields', id, fields: { Overview: 'Different appearance' } }] });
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

    function manual(subject, overrides = {}) {
        return multihog.commitVisualReference({ chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, reference: 'data:image/png;base64,AQID',
            mutationId: 'manual-reference', ...overrides });
    }

    test('manual imports accept only subject identity and atomically preserve unrelated visual fields', () => {
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        const result = manual(subject);
        expect(result).toMatchObject({ subjectId: subject.id, revision: 1 });
        expect(result.reference).toMatch(/^\/api\/multihog\/images\/media\/[a-f0-9]{64}$/);
        expect(result.value.customPortraits.sera).toBe(result.reference);
        expect(manual(subject)).toEqual(result);
        expect(() => manual(subject, { target: { subjectId: subject.id, subjectChecksum: subject.checksum, key: 'Other' }, mutationId: 'forged-key' }))
            .toThrow(expect.objectContaining({ code: 'INVALID_VISUAL_REFERENCE' }));
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(1);
    });

    test('a manual approval follows a lore rename, never a new NPC with the old display label', () => {
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'manual-rename', operations: [{ op: 'patch', id, label: 'Serena' }] });
        seedNpc('Sera', 'New NPCs');
        const result = manual(subject);
        expect(result.value.customPortraits.serena).toBe(result.reference);
        expect(result.value.customPortraits.sera).toBeUndefined();
    });

    test('stale chat, visual and source revisions fail without storing imported bytes', () => {
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        expect(() => manual(subject, { expectedChatRevision: chat.revision + 1 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(() => manual(subject, { expectedVisualRevision: 1 })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'manual-body-change', operations: [{ op: 'replace', id, content: 'Different appearance' }] });
        expect(() => manual(subject)).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_CONFLICT' }));
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(0);
    });

    test('foreign and deleted subjects cannot receive a manual approval', () => {
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Other', mutationId: 'manual-other' });
        expect(() => manual(subject, { chatId: other.chatId, expectedChatRevision: other.revision })).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        lore.commitEntries({ scopeId: chat.chatId, mutationId: 'manual-delete', operations: [{ op: 'delete', id }] });
        seedNpc('Sera', 'Replacement NPCs');
        expect(() => manual(subject)).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(0);
    });

    test('manual clear preserves other images and shared bytes; malformed references do not commit', () => {
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        const result = manual(subject);
        const locationId = lore.commitEntries({ scopeId: chat.chatId, mutationId: 'ward-entry', operations: [
            { op: 'create', book: 'Locations', category: 'LOC', label: 'Ward', content: 'A ward', keys: ['Ward'] },
        ] }).created[0].id;
        const location = resolve({ kind: 'location', entryId: locationId }, 'ward-subject').subject;
        manual(location, { expectedVisualRevision: 1, reference: result.reference, mutationId: 'other-image' });
        const clear = manual(subject, { expectedVisualRevision: 2, reference: null, mutationId: 'manual-clear' });
        expect(clear.value.customPortraits).toEqual({});
        expect(clear.value.customLocationImages.Ward).toBe(result.reference);
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(1);
        for (const reference of ['javascript:alert(1)', '', '/api/multihog/images/media/' + 'a'.repeat(64)]) {
            expect(() => manual(subject, { expectedVisualRevision: 3, reference, mutationId: `bad-${reference}` })).toThrow();
        }
        expect(multihog.getComponent('campaign', chat.chatId, 'visual').revision).toBe(3);
    });

    test('manual approval rolls back on failure and seals a lost acknowledgement idempotently', () => {
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        multihog.testHooks.beforeCommit = () => { throw new Error('injected'); };
        expect(() => manual(subject)).toThrow('injected');
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(0);
        delete multihog.testHooks.beforeCommit;
        multihog.testHooks.afterCommit = () => { throw new Error('lost acknowledgement'); };
        expect(() => manual(subject)).toThrow('lost acknowledgement');
        delete multihog.testHooks.afterCommit;
        expect(manual(subject).revision).toBe(1);
        expect(multihog.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n).toBe(1);
    });

    test('benched party actors remain explicit committed subjects', () => {
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0, mutationId: 'benched',
            operations: [{ type: 'set', path: 'currentMemo', value: '[BENCHED PARTY]\nSera: 10/12 HP\n[/BENCHED PARTY]' }] });
        const subject = resolve({ kind: 'character', label: 'Sera' }).subject;
        expect(subject.kind).toBe('memo');
        expect(manual(subject).value.customPortraits.sera).toBeTruthy();
    });

    test.each(['generated', 'manual'])('corruption recovery replays acknowledged %s subject identity and image attachment together', async mode => {
        await maintainRecoveryBases(app);
        const id = seedNpc(); const subject = resolve({ kind: 'npc', entryId: id }).subject;
        let completed;
        if (mode === 'generated') { queue(subject); completed = finish(multihog.images.claim()); }
        else {
            const result = manual(subject);
            completed = { output: { reference: result.reference, checksum: result.reference.split('/').pop() } };
        }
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
