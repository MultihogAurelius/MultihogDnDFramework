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

function timestamp() {
    return new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
}

function quoteSqliteString(value) {
    return `'${String(value).replaceAll("'", "''")}'`;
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
        return { databasePath: destination, migrated: false };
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

        if (fs.existsSync(loreSource)) {
            loreSnapshot = path.join(archiveRoot, 'lorebooks.sqlite3');
            await makeVerifiedSnapshot(loreSource, loreSnapshot);
            importLoreSnapshot(temporary, loreSnapshot);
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
