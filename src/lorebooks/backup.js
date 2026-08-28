import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';

const DAILY_RETENTION = 14;
const WEEKLY_RETENTION = 8;

function backupDirectory(repository) {
    return path.join(repository.userRoot, 'backups', 'lorebooks');
}

function dateStamp(date = new Date()) {
    return date.toISOString().slice(0, 10);
}

function weekStamp(date = new Date()) {
    const value = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    value.setUTCDate(value.getUTCDate() + 4 - (value.getUTCDay() || 7));
    const yearStart = new Date(Date.UTC(value.getUTCFullYear(), 0, 1));
    const week = Math.ceil((((value - yearStart) / 86400000) + 1) / 7);
    return `${value.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function verifyLorebookDatabase(filePath) {
    const database = new DatabaseSync(filePath, { readOnly: true, allowExtension: false });
    try {
        const results = database.prepare('PRAGMA quick_check').all().map(row => Object.values(row)[0]);
        return { healthy: results.every(value => value === 'ok'), results };
    } finally {
        database.close();
        for (const suffix of ['-wal', '-shm']) fs.rmSync(`${filePath}${suffix}`, { force: true });
    }
}

export async function createLorebookBackup(repository, kind = 'manual') {
    repository.reconcileProjections();
    const directory = backupDirectory(repository);
    fs.mkdirSync(directory, { recursive: true });
    const now = new Date();
    const suffix = kind === 'daily' ? dateStamp(now)
        : kind === 'weekly' ? weekStamp(now)
            : now.toISOString().replace(/[:.]/g, '-');
    const name = `lorebooks-${kind}-${suffix}.sqlite3`;
    const destination = path.join(directory, name);
    if (!fs.existsSync(destination)) await backup(repository.database, destination);
    const verification = verifyLorebookDatabase(destination);
    if (!verification.healthy) {
        fs.rmSync(destination, { force: true });
        throw new Error('The lorebook database backup failed verification.');
    }
    prune(directory, 'daily', DAILY_RETENTION);
    prune(directory, 'weekly', WEEKLY_RETENTION);
    return { name, size: fs.statSync(destination).size, createdAt: fs.statSync(destination).birthtimeMs, verification };
}

function prune(directory, kind, retention) {
    const files = fs.readdirSync(directory)
        .filter(name => name.startsWith(`lorebooks-${kind}-`) && name.endsWith('.sqlite3'))
        .map(name => ({ name, modifiedAt: fs.statSync(path.join(directory, name)).mtimeMs }))
        .sort((a, b) => b.modifiedAt - a.modifiedAt);
    for (const file of files.slice(retention)) fs.rmSync(path.join(directory, file.name), { force: true });
}

export async function createScheduledLorebookBackups(repository) {
    await createLorebookBackup(repository, 'daily');
    await createLorebookBackup(repository, 'weekly');
}
