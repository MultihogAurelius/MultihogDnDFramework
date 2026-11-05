import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { userStateDatabasePath } from './paths.js';

const unavailableRoots = new Map();

export function markUserStateUnavailable(userRoot, error) {
    unavailableRoots.set(userRoot, error);
}

export function assertUserStateAvailable(userRoot) {
    const failure = unavailableRoots.get(userRoot);
    if (failure) throw Object.assign(new Error(failure.message, { cause: failure }), {
        code: 'DATABASE_UNAVAILABLE', status: 503,
    });
}

function verifyDatabase(databasePath) {
    const database = new DatabaseSync(databasePath, {
        allowExtension: false,
        readOnly: true,
    });
    try {
        const failures = database.prepare('PRAGMA quick_check').all()
            .filter(row => Object.values(row)[0] !== 'ok');
        if (failures.length) throw new Error(`SQLite quick_check failed: ${JSON.stringify(failures)}`);
    } finally {
        database.close();
    }
}

/**
 * Opens the first-party authority without importing any legacy store. Split
 * databases, settings.json, JSONL chats, and JSON projections are deliberately
 * ignored. Each repository creates its own schema after this health gate.
 * @param {import('../users.js').UserDirectoryList} directories User directories.
 */
export function initializeUserStateDatabase(directories) {
    const databasePath = userStateDatabasePath(directories.root);
    const created = !fs.existsSync(databasePath);
    if (created) {
        const database = new DatabaseSync(databasePath, { allowExtension: false });
        database.close();
    }
    verifyDatabase(databasePath);
    return { databasePath, created };
}
