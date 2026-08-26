#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { createScheduledBackups } from '../src/app-state/backup.js';
import { DOCUMENT_TYPES, SINGLETON_DOCUMENT_KEY } from '../src/app-state/document-types.js';
import { migrateLegacySettings } from '../src/app-state/migration.js';
import { AppStateRepository } from '../src/app-state/repository.js';

const userRoot = path.resolve(process.argv[2] || '');
const sourceSettings = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!process.argv[2] || !fs.existsSync(userRoot)) {
    console.error('Usage: node scripts/migrate-app-state.js <private-user-root> [source-settings.json]');
    process.exitCode = 2;
} else {
    const repository = new AppStateRepository(userRoot);
    try {
        const manifest = migrateLegacySettings(repository, userRoot);
        await createScheduledBackups(repository);
        const native = repository.getDocument(DOCUMENT_TYPES.NATIVE_SETTINGS, SINGLETON_DOCUMENT_KEY);
        const global = repository.getDocument(DOCUMENT_TYPES.MULTIHOG_GLOBAL, SINGLETON_DOCUMENT_KEY);
        const campaigns = repository.listDocuments(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN);
        const sourceChecksum = sourceSettings && fs.existsSync(sourceSettings)
            ? crypto.createHash('sha256').update(fs.readFileSync(sourceSettings)).digest('hex')
            : null;
        const checksums = campaigns.map(document => document.checksum);
        console.log(JSON.stringify({
            databasePath: repository.databasePath,
            healthy: true,
            manifest,
            sourceStillMatches: sourceChecksum ? sourceChecksum === manifest.sourceChecksum : null,
            native: { revision: native.revision, checksum: native.checksum },
            multihogGlobal: { revision: global.revision, checksum: global.checksum },
            campaigns: {
                count: campaigns.length,
                uniqueChecksums: new Set(checksums).size,
                totalJsonBytes: campaigns.reduce((sum, document) => sum + Buffer.byteLength(JSON.stringify(document.value)), 0),
            },
        }, null, 2));
    } finally {
        repository.close();
    }
}
