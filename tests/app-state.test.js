import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDatabaseBackup, restoreDatabaseBackup, verifyDatabaseFile } from '../src/app-state/backup.js';
import { DOCUMENT_TYPES, SINGLETON_DOCUMENT_KEY } from '../src/app-state/document-types.js';
import { MutationReuseError, RevisionConflictError, WriterLeaseError } from '../src/app-state/errors.js';
import { splitLegacySettings } from '../src/app-state/migration.js';
import { AppStateRepository } from '../src/app-state/repository.js';

describe('race-proof application state', () => {
    let directory;
    let repository;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-app-state-'));
        repository = new AppStateRepository(directory);
    });

    afterEach(() => {
        repository?.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test('accepts exactly one writer for a shared expected revision', () => {
        const lease = repository.acquireLease('tab-a');
        const first = repository.commitDocument({
            type: DOCUMENT_TYPES.NATIVE_SETTINGS,
            key: SINGLETON_DOCUMENT_KEY,
            value: { winner: 'first' },
            expectedRevision: 0,
            mutationId: 'first',
            leaseToken: lease.token,
        });

        expect(first.revision).toBe(1);
        expect(() => repository.commitDocument({
            type: DOCUMENT_TYPES.NATIVE_SETTINGS,
            key: SINGLETON_DOCUMENT_KEY,
            value: { winner: 'stale' },
            expectedRevision: 0,
            mutationId: 'stale',
            leaseToken: lease.token,
        })).toThrow(RevisionConflictError);
        expect(repository.getDocument(DOCUMENT_TYPES.NATIVE_SETTINGS, SINGLETON_DOCUMENT_KEY).value)
            .toEqual({ winner: 'first' });
    });

    test('makes identical mutation retries idempotent and rejects mismatched reuse', () => {
        const lease = repository.acquireLease('tab-a');
        const request = {
            type: DOCUMENT_TYPES.MULTIHOG_GLOBAL,
            key: SINGLETON_DOCUMENT_KEY,
            value: { theme: 'night' },
            expectedRevision: 0,
            mutationId: 'same-mutation',
            leaseToken: lease.token,
        };
        const first = repository.commitDocument(request);
        const retry = repository.commitDocument(request);
        expect(retry).toMatchObject({ revision: first.revision, checksum: first.checksum, idempotent: true });
        expect(() => repository.commitDocument({ ...request, value: { theme: 'day' } })).toThrow(MutationReuseError);
    });

    test('rolls back a failure between the document write and receipt', () => {
        repository.close();
        repository = new AppStateRepository(directory, { testHooks: { afterDocumentWrite: () => { throw new Error('injected'); } } });
        const lease = repository.acquireLease('tab-a');
        expect(() => repository.commitDocument({
            type: DOCUMENT_TYPES.MULTIHOG_CAMPAIGN,
            key: 'chat-a',
            value: { memo: 'must not survive' },
            expectedRevision: 0,
            mutationId: 'rollback',
            leaseToken: lease.token,
        })).toThrow('injected');
        expect(repository.getDocument(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN, 'chat-a')).toBeNull();
    });

    test('allows one tab to write and rejects a second tab', () => {
        const first = repository.acquireLease('tab-a');
        const second = repository.acquireLease('tab-b');
        expect(first.writable).toBe(true);
        expect(second.writable).toBe(false);
        expect(() => repository.commitDocument({
            type: 'test', key: 'one', value: {}, expectedRevision: 0, mutationId: 'blocked', leaseToken: 'wrong',
        })).toThrow(WriterLeaseError);
    });

    test('permits safe writer takeover after lease expiry', () => {
        repository.acquireLease('tab-a');
        repository.database.prepare('UPDATE writer_lease SET expires_at = ? WHERE singleton = 1').run(Date.now() - 1);
        const takeover = repository.acquireLease('tab-b');
        expect(takeover).toMatchObject({ writable: true, ownerId: 'tab-b' });
    });

    test('retains only 25 ordinary checkpoints per document', () => {
        const lease = repository.acquireLease('tab-a');
        repository.commitDocument({
            type: 'test', key: 'checkpointed', value: { a: 1 }, expectedRevision: 0, mutationId: 'seed', leaseToken: lease.token,
        });
        for (let index = 0; index < 30; index++) repository.createCheckpoint('test', 'checkpointed', 'manual');
        expect(repository.listCheckpoints('test', 'checkpointed')).toHaveLength(25);
    });

    test('verifies, restores, and quarantines a whole-database backup', async () => {
        const lease = repository.acquireLease('tab-a');
        repository.commitDocument({
            type: 'test', key: 'restored', value: { version: 1 }, expectedRevision: 0, mutationId: 'one', leaseToken: lease.token,
        });
        const backup = await createDatabaseBackup(repository, 'manual');
        repository.commitDocument({
            type: 'test', key: 'restored', value: { version: 2 }, expectedRevision: 1, mutationId: 'two', leaseToken: lease.token,
        });
        const result = await restoreDatabaseBackup(directory, backup.name, () => {
            repository.close();
            repository = null;
        });
        expect(result.verification.healthy).toBe(true);
        repository = new AppStateRepository(directory);
        expect(repository.getDocument('test', 'restored').value).toEqual({ version: 1 });
        expect(fs.existsSync(result.quarantineDirectory)).toBe(true);
    });

    test('rejects a corrupt database during verification', async () => {
        const corrupt = path.join(directory, 'corrupt.sqlite3');
        fs.writeFileSync(corrupt, 'not a database');
        await expect(verifyDatabaseFile(corrupt)).rejects.toThrow();
    });
});

describe('legacy Multihog split', () => {
    test('moves only the explicit owner projection and preserves partition-only fields', () => {
        const result = splitLegacySettings({
            username: 'player',
            extension_settings: {
                other: { enabled: true },
                rpg_tracker: {
                    chatLinkEnabled: true,
                    chatStateProjectionOwner: 'chat-b',
                    currentMemo: 'new live memo',
                    chatStates: {
                        'chat-a': { currentMemo: 'chat a' },
                        'chat-b': { currentMemo: 'old memo', campaignBooks: ['Keep Me'], dungeonReality: { sites: { one: {} } } },
                    },
                },
            },
        });
        expect(result.nativeSettings.extension_settings.rpg_tracker).toBeUndefined();
        expect(result.nativeSettings.extension_settings.other).toEqual({ enabled: true });
        expect(result.multihogGlobal).toEqual({ chatLinkEnabled: true });
        expect(result.campaigns.get('chat-a').currentMemo).toBe('chat a');
        expect(result.campaigns.get('chat-b')).toMatchObject({
            currentMemo: 'new live memo', campaignBooks: ['Keep Me'], dungeonReality: { sites: { one: {} } },
        });
    });

    test('refuses an ambiguous live projection', () => {
        expect(() => splitLegacySettings({
            extension_settings: { rpg_tracker: { currentMemo: 'unknown owner', chatStates: { a: {}, b: {} } } },
        })).toThrow(/Refusing to guess/);
    });
});
