import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { SETTINGS_FILE } from '../constants.js';
import { DOCUMENT_TYPES, MULTIHOG_CAMPAIGN_PROJECTION_KEYS, SINGLETON_DOCUMENT_KEY } from './document-types.js';
import { MigrationError } from './errors.js';

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function splitLegacySettings(legacySettings) {
    if (!legacySettings || typeof legacySettings !== 'object' || Array.isArray(legacySettings)) {
        throw new MigrationError('Legacy settings are not a JSON object.');
    }
    const nativeSettings = clone(legacySettings);
    const extensionSettings = nativeSettings.extension_settings && typeof nativeSettings.extension_settings === 'object'
        ? nativeSettings.extension_settings
        : {};
    const tracker = extensionSettings.rpg_tracker;
    delete extensionSettings.rpg_tracker;
    nativeSettings.extension_settings = extensionSettings;

    const trackerSettings = tracker && typeof tracker === 'object' && !Array.isArray(tracker) ? clone(tracker) : {};
    // Stage 1's destructive reset deliberately removed campaigns. Initial
    // SQLite adoption must not recreate them from an old settings projection.
    delete trackerSettings.chatStates;
    delete trackerSettings.chatStateProjectionOwner;
    for (const key of MULTIHOG_CAMPAIGN_PROJECTION_KEYS) delete trackerSettings[key];

    return { nativeSettings, multihogGlobal: trackerSettings };
}

export function migrateLegacySettings(repository, userRoot) {
    if (repository.getMetadata('migration-manifest')) return JSON.parse(repository.getMetadata('migration-manifest'));
    if (repository.listDocuments(DOCUMENT_TYPES.NATIVE_SETTINGS).length > 0) {
        throw new MigrationError('Documents exist without a migration manifest. Manual recovery is required.');
    }

    const legacyPath = path.join(userRoot, SETTINGS_FILE);
    if (!fs.existsSync(legacyPath)) {
        if (repository.getMetadata('unified-migration')) {
            const sourceChecksum = crypto.createHash('sha256').update('blank-unified-settings-v1').digest('hex');
            const documents = [
                { type: DOCUMENT_TYPES.NATIVE_SETTINGS, key: SINGLETON_DOCUMENT_KEY, value: {} },
                { type: DOCUMENT_TYPES.MULTIHOG_GLOBAL, key: SINGLETON_DOCUMENT_KEY, value: {} },
            ];
            const manifest = {
                version: 1,
                sourceFile: null,
                sourceBytes: 0,
                sourceChecksum,
                nativeDocumentCount: 1,
                multihogGlobalDocumentCount: 1,
                multihogCampaignDocumentCount: 0,
                initializedBlank: true,
            };
            repository.importDocuments(documents, manifest);
            return manifest;
        }
        throw new MigrationError(`Legacy ${SETTINGS_FILE} was not found. Refusing to initialize an empty database.`);
    }
    const source = fs.readFileSync(legacyPath);
    const sourceChecksum = crypto.createHash('sha256').update(source).digest('hex');
    let legacySettings;
    try {
        legacySettings = JSON.parse(source.toString('utf8'));
    } catch (error) {
        throw new MigrationError(`Legacy ${SETTINGS_FILE} is invalid JSON.`, { cause: error.message });
    }
    const split = splitLegacySettings(legacySettings);
    const documents = [
        { type: DOCUMENT_TYPES.NATIVE_SETTINGS, key: SINGLETON_DOCUMENT_KEY, value: split.nativeSettings },
        { type: DOCUMENT_TYPES.MULTIHOG_GLOBAL, key: SINGLETON_DOCUMENT_KEY, value: split.multihogGlobal },
    ];
    const manifest = {
        version: 1,
        sourceFile: SETTINGS_FILE,
        sourceBytes: source.length,
        sourceChecksum,
        nativeDocumentCount: 1,
        multihogGlobalDocumentCount: 1,
        multihogCampaignDocumentCount: 0,
    };
    repository.importDocuments(documents, manifest);

    for (const document of documents) {
        const imported = repository.getDocument(document.type, document.key);
        if (!imported || JSON.stringify(imported.value) !== JSON.stringify(document.value)) {
            throw new MigrationError('Post-import document verification failed.', { type: document.type, key: document.key });
        }
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveDirectory = path.join(userRoot, 'backups', 'app-state-legacy', timestamp);
    fs.mkdirSync(archiveDirectory, { recursive: true });
    const archivedSettingsPath = path.join(archiveDirectory, SETTINGS_FILE);
    fs.renameSync(legacyPath, archivedSettingsPath);
    fs.writeFileSync(path.join(archiveDirectory, 'migration-manifest.json'), JSON.stringify({
        ...manifest,
        databasePath: repository.databasePath,
        archivedSettingsPath,
        importedAt: Date.now(),
    }, null, 2));
    return manifest;
}
