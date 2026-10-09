import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { ImageJobRepository } from '../src/multihog/image-jobs.js';
import { decodeImageImport } from '../src/multihog/managed-media.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('SQLite managed image imports', () => {
    let root, directories, app, chats, repo, chat;
    const dataUrl = 'data:image/png;base64,AQID';
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-media-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root);
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repo = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Images', mutationId: 'create' });
    });
    afterEach(() => { repo?.close(); chats?.close(); app?.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const count = () => repo.database.prepare('SELECT count(*) n FROM multihog_image_media').get().n;
    function attach(mutationId = 'attach', expectedRevision = 0, reference = dataUrl) {
        return repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'visual', expectedRevision, mutationId,
            operations: [{ type: 'set', path: 'customPortraits', value: { Sera: reference, Other: 'retained' } }] });
    }
    test('bytes and reference commit atomically, deduplicate and retry idempotently', () => {
        const result = attach();
        expect(result.value.customPortraits.Sera).toMatch(/^\/api\/multihog\/images\/media\/[a-f0-9]{64}$/);
        expect(result.value.customPortraits.Other).toBe('retained');
        expect([...repo.images.media(result.value.customPortraits.Sera.split('/').pop()).content]).toEqual([1, 2, 3]);
        expect(attach()).toMatchObject({ revision: 1, idempotent: true });
        attach('attach-again', 1);
        expect(count()).toBe(1);
    });
    test('stale revisions and failures roll back both media and references', () => {
        expect(() => attach('stale', 5)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(count()).toBe(0);
        repo.testHooks.beforeCommit = () => { throw new Error('injected'); };
        expect(() => attach()).toThrow('injected');
        expect(count()).toBe(0);
        expect(repo.getComponent('campaign', chat.chatId, 'visual').revision).toBe(0);
        delete repo.testHooks.beforeCommit;
        expect(attach().revision).toBe(1);
    });
    test('lost acknowledgement retries without adding a second media row or revision', () => {
        repo.testHooks.afterCommit = () => { throw new Error('lost acknowledgement'); };
        expect(() => attach()).toThrow('lost acknowledgement');
        delete repo.testHooks.afterCommit;
        expect(attach()).toMatchObject({ revision: 1, idempotent: true });
        expect(count()).toBe(1);
    });
    test('standalone imports require mutation IDs, enforce quota and reject reused IDs', () => {
        expect(() => repo.images.importMedia({ dataUrl })).toThrow(expect.objectContaining({ status: 428 }));
        const images = new ImageJobRepository(repo, { mediaLimitBytes: 3 });
        const first = images.importMedia({ dataUrl, mutationId: 'import' });
        expect(images.importMedia({ dataUrl, mutationId: 'import' })).toEqual(first);
        expect(() => images.importMedia({ dataUrl: 'data:image/png;base64,BAUG', mutationId: 'import' })).toThrow();
        expect(() => images.importMedia({ dataUrl: 'data:image/png;base64,BAUG', mutationId: 'over-limit' })).toThrow(expect.objectContaining({ code: 'IMAGE_MEDIA_LIMIT' }));
        expect(count()).toBe(1);
    });
    test('rejects malformed base64 and unsupported media without writing', () => {
        for (const value of ['data:image/svg+xml;base64,AQID', 'data:image/png;base64,AQ', 'data:image/png;base64,!!!!', 'https://example.invalid/image']) {
            expect(() => decodeImageImport(value)).toThrow();
        }
        expect(count()).toBe(0);
    });
    test('clearing a reference preserves shared authoritative media', () => {
        attach();
        repo.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'visual', expectedRevision: 1, mutationId: 'clear',
            operations: [{ type: 'set', path: 'customPortraits', value: {} }] });
        expect(count()).toBe(1);
    });
    test('corruption recovery replays acknowledged media and its reference together', async () => {
        await maintainRecoveryBases(chats);
        const result = attach();
        repo.close(); chats.close(); app.close(); repo = null; chats = null; app = null;
        fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'deliberately damaged');
        recoverUserStateDatabase(directories);
        app = new AppStateRepository(root);
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repo = new MultihogRepository(root);
        expect(repo.getComponent('campaign', chat.chatId, 'visual').value).toEqual(result.value);
        expect(count()).toBe(1);
        expect([...repo.images.media(result.value.customPortraits.Sera.split('/').pop()).content]).toEqual([1, 2, 3]);
    });
});
