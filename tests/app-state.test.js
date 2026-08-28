import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDatabaseBackup, restoreDatabaseBackup, verifyDatabaseFile } from '../src/app-state/backup.js';
import { DOCUMENT_TYPES, SINGLETON_DOCUMENT_KEY } from '../src/app-state/document-types.js';
import { MutationReuseError, RevisionConflictError } from '../src/app-state/errors.js';
import { splitLegacySettings } from '../src/app-state/migration.js';
import {
    absorbPortraitFilesIntoCampaigns,
    absorbPortraitFilesIntoRepository,
    parseManagedPortraitFilename,
    preserveCampaignImageMaps,
} from '../src/app-state/portrait-file-links.js';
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
        const first = repository.commitDocument({
            type: DOCUMENT_TYPES.NATIVE_SETTINGS,
            key: SINGLETON_DOCUMENT_KEY,
            value: { winner: 'first' },
            expectedRevision: 0,
            mutationId: 'first',
        });

        expect(first.revision).toBe(1);
        expect(() => repository.commitDocument({
            type: DOCUMENT_TYPES.NATIVE_SETTINGS,
            key: SINGLETON_DOCUMENT_KEY,
            value: { winner: 'stale' },
            expectedRevision: 0,
            mutationId: 'stale',
        })).toThrow(RevisionConflictError);
        expect(repository.getDocument(DOCUMENT_TYPES.NATIVE_SETTINGS, SINGLETON_DOCUMENT_KEY).value)
            .toEqual({ winner: 'first' });
    });

    test('makes identical mutation retries idempotent and rejects mismatched reuse', () => {
        const request = {
            type: DOCUMENT_TYPES.MULTIHOG_GLOBAL,
            key: SINGLETON_DOCUMENT_KEY,
            value: { theme: 'night' },
            expectedRevision: 0,
            mutationId: 'same-mutation',
        };
        const first = repository.commitDocument(request);
        const retry = repository.commitDocument(request);
        expect(retry).toMatchObject({ revision: first.revision, checksum: first.checksum, idempotent: true });
        expect(() => repository.commitDocument({ ...request, value: { theme: 'day' } })).toThrow(MutationReuseError);
    });

    test('rolls back a failure between the document write and receipt', () => {
        repository.close();
        repository = new AppStateRepository(directory, { testHooks: { afterDocumentWrite: () => { throw new Error('injected'); } } });
        expect(() => repository.commitDocument({
            type: DOCUMENT_TYPES.MULTIHOG_CAMPAIGN,
            key: 'chat-a',
            value: { memo: 'must not survive' },
            expectedRevision: 0,
            mutationId: 'rollback',
        })).toThrow('injected');
        expect(repository.getDocument(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN, 'chat-a')).toBeNull();
    });

    test('retains only 25 ordinary checkpoints per document', () => {
        repository.commitDocument({
            type: 'test', key: 'checkpointed', value: { a: 1 }, expectedRevision: 0, mutationId: 'seed',
        });
        for (let index = 0; index < 30; index++) repository.createCheckpoint('test', 'checkpointed', 'manual');
        expect(repository.listCheckpoints('test', 'checkpointed')).toHaveLength(25);
    });

    test('bounds ordinary checkpoints by compressed bytes while retaining the newest one', () => {
        repository.close();
        repository = new AppStateRepository(directory, { checkpointRetentionBytes: 2500 });
        repository.commitDocument({
            type: 'test', key: 'large-checkpoints', value: { data: crypto.randomBytes(1024).toString('hex') },
            expectedRevision: 0, mutationId: 'seed',
        });
        for (let index = 0; index < 5; index++) repository.createCheckpoint('test', 'large-checkpoints', 'manual');
        const checkpoints = repository.listCheckpoints('test', 'large-checkpoints');
        expect(checkpoints.length).toBeGreaterThanOrEqual(1);
        expect(checkpoints.reduce((total, checkpoint) => total + checkpoint.compressedBytes, 0)).toBeLessThanOrEqual(2500);
    });

    test('does not duplicate separately managed Multihog state in native settings', () => {
        repository.commitDocument({
            type: DOCUMENT_TYPES.NATIVE_SETTINGS,
            key: SINGLETON_DOCUMENT_KEY,
            value: { extension_settings: { rpg_tracker: { chatStates: { huge: 'payload' } }, other: { keep: true } } },
            expectedRevision: 0,
            mutationId: 'native-with-tracker',
        });
        expect(repository.getDocument(DOCUMENT_TYPES.NATIVE_SETTINGS, SINGLETON_DOCUMENT_KEY).value).toEqual({
            extension_settings: { other: { keep: true } },
        });
    });

    test('verifies, restores, and quarantines a whole-database backup', async () => {
        repository.commitDocument({
            type: 'test', key: 'restored', value: { version: 1 }, expectedRevision: 0, mutationId: 'one',
        });
        const backup = await createDatabaseBackup(repository, 'manual');
        repository.commitDocument({
            type: 'test', key: 'restored', value: { version: 2 }, expectedRevision: 1, mutationId: 'two',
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

    test('writes absorbed portrait links into SQLite campaign documents', () => {
        repository.commitDocument({
            type: DOCUMENT_TYPES.MULTIHOG_CAMPAIGN,
            key: 'My Chat',
            value: { currentMemo: 'keep me', customPortraits: {} },
            expectedRevision: 0,
            mutationId: 'seed',
        });
        const portraitsDir = path.join(directory, 'user', 'images', 'multihogframework_portraits');
        fs.mkdirSync(portraitsDir, { recursive: true });
        fs.writeFileSync(path.join(portraitsDir, 'My_Chat__Drazog_the_Bold__1700000000000.png'), 'png');

        const first = absorbPortraitFilesIntoRepository(repository, directory);
        expect(first.added).toBe(1);
        expect(repository.getDocument(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN, 'My Chat').value).toMatchObject({
            currentMemo: 'keep me',
            customPortraits: {
                'Drazog the Bold': 'user/images/multihogframework_portraits/My_Chat__Drazog_the_Bold__1700000000000.png',
            },
        });
        expect(absorbPortraitFilesIntoRepository(repository, directory).added).toBe(0);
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

describe('portrait file absorption', () => {
    test('relinks surviving portrait files into empty campaign maps without clobbering existing links', () => {
        expect(parseManagedPortraitFilename('My_Chat__Drazog_the_Bold__1700000000000.png')).toMatchObject({
            chatSegment: 'My_Chat',
            isLocation: false,
            key: 'Drazog the Bold',
            timestamp: 1700000000000,
        });
        expect(parseManagedPortraitFilename('My_Chat__loc__Forest____Clearing__1700000000001.png')).toMatchObject({
            isLocation: true,
            key: 'Forest :: Clearing',
        });

        const files = [
            { filename: 'My_Chat__Drazog_the_Bold__1700000000000.png', storedPath: 'user/images/multihogframework_portraits/new.png', timestamp: 1700000000000 },
            { filename: 'My_Chat__Drazog_the_Bold__1600000000000.png', storedPath: 'user/images/multihogframework_portraits/old.png', timestamp: 1600000000000 },
            { filename: 'Other_Chat__Alice.png', storedPath: 'user/images/multihogframework_portraits/alice.png', timestamp: 0 },
        ];
        const { campaigns, added } = absorbPortraitFilesIntoCampaigns({
            'My Chat': { currentMemo: 'keep me', customPortraits: { Hero: 'keep.png' } },
        }, files, ['My Chat', 'Other Chat']);

        expect(added).toBe(2);
        expect(campaigns['My Chat'].currentMemo).toBe('keep me');
        expect(campaigns['My Chat'].customPortraits).toEqual({
            Hero: 'keep.png',
            'Drazog the Bold': 'user/images/multihogframework_portraits/new.png',
        });
        expect(campaigns['Other Chat'].customPortraits.Alice).toBe('user/images/multihogframework_portraits/alice.png');
    });

    test('refuses empty portrait maps that would wipe stored campaign links', () => {
        const existing = {
            currentMemo: 'keep me',
            customPortraits: { Drazog: 'keep.png' },
            customLocationImages: { Camp: 'camp.png' },
        };
        const incoming = { currentMemo: 'new memo', customPortraits: {}, customLocationImages: {} };
        expect(preserveCampaignImageMaps(incoming, existing)).toMatchObject({
            currentMemo: 'new memo',
            customPortraits: { Drazog: 'keep.png' },
            customLocationImages: { Camp: 'camp.png' },
        });
        expect(preserveCampaignImageMaps(incoming, existing, { allowEmpty: true }).customPortraits).toEqual({});
        expect(preserveCampaignImageMaps(incoming, existing, { checkpointReason: 'purge-portraits' }).customPortraits).toEqual({});
    });
});
