import { DatabaseSync } from 'node:sqlite';

function failures(database) {
    return database.prepare('PRAGMA quick_check').all().filter(row => row.quick_check !== 'ok');
}

/** Recheck a connection-local FTS diagnostic against a fresh committed view. */
export function userStateQuickCheckFailures(database) {
    const result = failures(database);
    if (!result.length || database.isTransaction
        || !result.every(row => row.quick_check.startsWith('malformed inverted index for FTS5 table '))) return result;
    const filename = database.location();
    if (!filename || filename === ':memory:') return result;
    const verification = new DatabaseSync(filename, { readOnly: true, allowExtension: false, timeout: 5000 });
    try {
        return failures(verification);
    } finally {
        verification.close();
    }
}
