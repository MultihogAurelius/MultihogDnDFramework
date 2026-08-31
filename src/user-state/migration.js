import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

import { AppStateRepository } from '../app-state/repository.js';
import { LorebookRepository } from '../lorebooks/repository.js';
import { USER_STATE_DATABASE } from './paths.js';

const LORE_TABLES = Object.freeze([
    'lorebook_metadata', 'lorebooks', 'entries', 'entry_keywords', 'scope_books',
    'mutation_receipts', 'scope_state', 'lore_change_sets', 'projection_tombstones',
]);

const APP_TABLES = Object.freeze([
    'history_blobs', 'documents', 'campaign_history', 'campaign_redo', 'write_receipts',
]);

function timestamp() {
    return new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
}

function quoteSqliteString(value) {
    return `'${String(value).replaceAll("'", "''")}'`;
}

function tableExists(database, schema, table) {
    return Boolean(database.prepare(`SELECT 1 FROM ${schema}.sqlite_master
        WHERE type = 'table' AND name = ?`).get(table));
}

function metadataValue(database, key) {
    return database.prepare('SELECT value FROM app_metadata WHERE key = ?').get(key)?.value ?? null;
}

function uniqueChatIdsByLegacyName(database) {
    const candidates = new Map();
    const add = (name, chatId) => {
        const key = String(name || '');
        if (!key) return;
        if (!candidates.has(key)) candidates.set(key, new Set());
        candidates.get(key).add(String(chatId));
    };
    if (tableExists(database, 'main', 'chat_migration_manifests')) {
        for (const row of database.prepare('SELECT source_path, chat_id FROM chat_migration_manifests').all()) {
            add(path.parse(row.source_path).name, row.chat_id);
        }
    }
    if (tableExists(database, 'main', 'chats')) {
        for (const row of database.prepare('SELECT display_name, id FROM chats').all()) add(row.display_name, row.id);
    }
    return new Map([...candidates].flatMap(([name, ids]) => ids.size === 1 ? [[name, [...ids][0]]] : []));
}

function verifyDatabase(databasePath) {
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const failures = database.prepare('PRAGMA quick_check').all()
            .filter(row => Object.values(row)[0] !== 'ok');
        if (failures.length) throw new Error(`SQLite quick_check failed: ${JSON.stringify(failures)}`);
    } finally {
        database.close();
    }
}

async function makeVerifiedSnapshot(sourcePath, destinationPath) {
    const source = new DatabaseSync(sourcePath, { timeout: 5000 });
    try {
        source.exec('PRAGMA busy_timeout = 5000');
        source.exec('PRAGMA wal_checkpoint(FULL)');
        await backup(source, destinationPath);
    } finally {
        source.close();
    }
    verifyDatabase(destinationPath);
}

function ensureSchemas(userRoot, worldsDirectory, databasePath) {
    const app = new AppStateRepository(userRoot, { databasePath });
    app.close();
    const lore = new LorebookRepository(userRoot, {
        databasePath,
        worldsDirectory,
        importExisting: false,
    });
    lore.close();
}

function importLoreSnapshot(targetPath, sourcePath) {
    const database = new DatabaseSync(targetPath, {
        enableForeignKeyConstraints: true,
        timeout: 5000,
    });
    database.exec('PRAGMA foreign_keys = ON');
    database.exec('PRAGMA recursive_triggers = ON');
    database.exec(`ATTACH DATABASE ${quoteSqliteString(sourcePath)} AS legacy_lore`);
    database.exec('BEGIN IMMEDIATE');
    try {
        for (const table of LORE_TABLES) {
            const exists = database.prepare(`SELECT 1 FROM legacy_lore.sqlite_master
                WHERE type = 'table' AND name = ?`).get(table);
            if (!exists) continue;
            database.exec(`INSERT OR ABORT INTO main.${table} SELECT * FROM legacy_lore.${table}`);
        }
        database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('unified-lore-imported', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(Date.now()));
        database.exec("INSERT INTO entry_fts(entry_fts) VALUES ('rebuild')");
        database.exec('COMMIT');
    } catch (error) {
        database.exec('ROLLBACK');
        throw error;
    } finally {
        database.exec('DETACH DATABASE legacy_lore');
        database.close();
    }
}

function importAppSnapshot(targetPath, sourcePath) {
    const database = new DatabaseSync(targetPath, {
        enableForeignKeyConstraints: true,
        timeout: 5000,
    });
    database.exec('PRAGMA foreign_keys = ON');
    database.exec(`ATTACH DATABASE ${quoteSqliteString(sourcePath)} AS legacy_app`);
    database.exec('BEGIN IMMEDIATE');
    try {
        const sourceCount = tableExists(database, 'legacy_app', 'documents')
            ? Number(database.prepare('SELECT count(*) AS count FROM legacy_app.documents').get().count)
            : 0;
        const targetCount = Number(database.prepare('SELECT count(*) AS count FROM main.documents').get().count);
        if (sourceCount && targetCount) {
            const mismatch = database.prepare(`SELECT 1 FROM legacy_app.documents source
                LEFT JOIN main.documents target ON target.document_type = source.document_type
                    AND target.document_key = source.document_key
                WHERE target.document_key IS NULL OR target.revision != source.revision
                    OR target.checksum != source.checksum LIMIT 1`).get();
            if (mismatch || sourceCount !== targetCount) {
                throw new Error('Unified and split application documents both contain different state. Manual recovery is required.');
            }
        } else if (sourceCount) {
            for (const table of APP_TABLES) {
                if (!tableExists(database, 'legacy_app', table)) continue;
                database.exec(`INSERT OR ABORT INTO main.${table} SELECT * FROM legacy_app.${table}`);
            }

            const chatIdsByName = uniqueChatIdsByLegacyName(database);
            const campaignKeys = database.prepare(`SELECT document_key FROM main.documents
                WHERE document_type = 'multihog-campaign'`).all().map(row => row.document_key);
            for (const legacyKey of campaignKeys) {
                const chatId = chatIdsByName.get(legacyKey);
                if (!chatId || chatId === legacyKey) continue;
                const collision = database.prepare(`SELECT 1 FROM main.documents
                    WHERE document_type = 'multihog-campaign' AND document_key = ?`).get(chatId);
                if (collision) throw new Error(`Campaign migration target already exists for chat ${chatId}.`);
                database.prepare(`UPDATE main.documents SET document_key = ?
                    WHERE document_type = 'multihog-campaign' AND document_key = ?`).run(chatId, legacyKey);
                for (const table of ['campaign_history', 'campaign_redo']) {
                    if (tableExists(database, 'main', table)) {
                        database.prepare(`UPDATE main.${table} SET campaign_key = ? WHERE campaign_key = ?`)
                            .run(chatId, legacyKey);
                    }
                }
                if (tableExists(database, 'main', 'write_receipts')) {
                    database.prepare(`UPDATE main.write_receipts SET document_key = ?
                        WHERE document_type = 'multihog-campaign' AND document_key = ?`).run(chatId, legacyKey);
                }
            }
        }

        if (tableExists(database, 'legacy_app', 'app_metadata')) {
            const manifest = database.prepare(`SELECT value FROM legacy_app.app_metadata
                WHERE key = 'migration-manifest'`).get()?.value;
            if (manifest) database.prepare(`INSERT INTO main.app_metadata(key, value) VALUES ('migration-manifest', ?)
                ON CONFLICT(key) DO NOTHING`).run(manifest);
        }
        database.prepare(`INSERT INTO main.app_metadata(key, value) VALUES ('unified-app-imported', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({
            importedAt: Date.now(),
            sourceDocuments: sourceCount,
        }));
        database.exec('COMMIT');
    } catch (error) {
        database.exec('ROLLBACK');
        throw error;
    } finally {
        database.exec('DETACH DATABASE legacy_app');
        database.close();
    }
}

function loreContentCount(databasePath) {
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
        let count = 0;
        for (const table of ['lorebooks', 'entries']) {
            if (tableExists(database, 'main', table)) {
                count += Number(database.prepare(`SELECT count(*) AS count FROM ${table}`).get().count);
            }
        }
        return count;
    } finally {
        database.close();
    }
}

async function resumeUnifiedUserState(directories, destination) {
    const userRoot = directories.root;
    const appSource = path.join(userRoot, 'app-state.sqlite3');
    const loreSource = path.join(userRoot, 'lorebooks.sqlite3');
    ensureSchemas(userRoot, directories.worlds, destination);

    const inspection = new DatabaseSync(destination, { timeout: 5000 });
    const appImported = Boolean(metadataValue(inspection, 'unified-app-imported'));
    const loreImported = Boolean(metadataValue(inspection, 'unified-lore-imported'));
    inspection.close();
    if (appImported && loreImported) return { databasePath: destination, migrated: false };

    const archiveRoot = path.join(userRoot, 'backups', 'pre-user-state-migration', timestamp());
    let appSnapshot = null;
    let loreSnapshot = null;
    let unifiedSnapshot = null;
    if ((!appImported && fs.existsSync(appSource)) || (!loreImported && fs.existsSync(loreSource))) {
        fs.mkdirSync(archiveRoot, { recursive: true });
        unifiedSnapshot = path.join(archiveRoot, 'user-state.before-resume.sqlite3');
        await makeVerifiedSnapshot(destination, unifiedSnapshot);
    }
    if (!appImported && fs.existsSync(appSource)) {
        appSnapshot = path.join(archiveRoot, 'app-state.sqlite3');
        await makeVerifiedSnapshot(appSource, appSnapshot);
        importAppSnapshot(destination, appSnapshot);
    }

    if (!loreImported && fs.existsSync(loreSource)) {
        const sourceContent = loreContentCount(loreSource);
        const targetContent = loreContentCount(destination);
        if (sourceContent && targetContent) {
            throw new Error('Unified and split lorebook databases both contain live content. Manual recovery is required.');
        }
        if (sourceContent) {
            loreSnapshot = path.join(archiveRoot, 'lorebooks.sqlite3');
            await makeVerifiedSnapshot(loreSource, loreSnapshot);
            importLoreSnapshot(destination, loreSnapshot);
        }
    }

    const database = new DatabaseSync(destination, { timeout: 5000 });
    try {
        if (!metadataValue(database, 'unified-app-imported') && !fs.existsSync(appSource)) {
            database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('unified-app-imported', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({ importedAt: Date.now(), sourceDocuments: 0 }));
        }
        if (!metadataValue(database, 'unified-lore-imported')) {
            database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('unified-lore-imported', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(Date.now()));
        }
        database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('unified-migration', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({
            completedAt: Date.now(), appSnapshot: Boolean(appSnapshot), loreSnapshot: Boolean(loreSnapshot),
            unifiedSnapshot: Boolean(unifiedSnapshot), archiveRoot,
        }));
        database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
        database.close();
    }
    verifyDatabase(destination);
    return { databasePath: destination, migrated: Boolean(appSnapshot || loreSnapshot), archiveRoot };
}

/**
 * Creates the single authoritative per-user database before any repositories open.
 * Existing databases and JSONL chats are retained in an immutable migration archive.
 * @param {import('../users.js').UserDirectoryList} directories User directories.
 */
export async function migrateUnifiedUserState(directories) {
    const userRoot = directories.root;
    const destination = path.join(userRoot, USER_STATE_DATABASE);
    if (fs.existsSync(destination)) {
        verifyDatabase(destination);
        return resumeUnifiedUserState(directories, destination);
    }

    const appSource = path.join(userRoot, 'app-state.sqlite3');
    const loreSource = path.join(userRoot, 'lorebooks.sqlite3');
    const archiveRoot = path.join(userRoot, 'backups', 'pre-user-state-migration', timestamp());
    const temporary = `${destination}.migrating`;
    fs.mkdirSync(archiveRoot, { recursive: true });
    fs.rmSync(temporary, { force: true });

    let appSnapshot = null;
    let loreSnapshot = null;
    try {
        if (fs.existsSync(appSource)) {
            appSnapshot = path.join(archiveRoot, 'app-state.sqlite3');
            await makeVerifiedSnapshot(appSource, appSnapshot);
            fs.copyFileSync(appSnapshot, temporary, fs.constants.COPYFILE_EXCL);
        }

        ensureSchemas(userRoot, directories.worlds, temporary);

        if (appSnapshot) {
            const database = new DatabaseSync(temporary, { timeout: 5000 });
            try {
                database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('unified-app-imported', ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({
                    importedAt: Date.now(), sourceDocuments: Number(database.prepare('SELECT count(*) AS count FROM documents').get().count),
                }));
            } finally {
                database.close();
            }
        }

        if (fs.existsSync(loreSource)) {
            loreSnapshot = path.join(archiveRoot, 'lorebooks.sqlite3');
            await makeVerifiedSnapshot(loreSource, loreSnapshot);
            importLoreSnapshot(temporary, loreSnapshot);
        } else {
            const database = new DatabaseSync(temporary, { timeout: 5000 });
            try {
                database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('unified-lore-imported', ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(Date.now()));
            } finally {
                database.close();
            }
        }

        for (const [source, name] of [[directories.chats, 'chats'], [directories.groupChats, 'group chats']]) {
            if (!fs.existsSync(source)) continue;
            fs.cpSync(source, path.join(archiveRoot, name), {
                recursive: true,
                errorOnExist: true,
                force: false,
            });
        }

        const database = new DatabaseSync(temporary, { timeout: 5000 });
        try {
            database.prepare(`INSERT INTO app_metadata(key, value) VALUES ('unified-migration', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({
                completedAt: Date.now(),
                appSnapshot: Boolean(appSnapshot),
                loreSnapshot: Boolean(loreSnapshot),
                archiveRoot,
            }));
            database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } finally {
            database.close();
        }
        verifyDatabase(temporary);
        fs.renameSync(temporary, destination);
        return { databasePath: destination, migrated: true, archiveRoot };
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}
