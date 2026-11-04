import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import { userStateDatabasePath } from '../user-state/paths.js';
import { pruneRegisteredRecoveryLog } from '../user-state/recovery-log-registry.js';

const DAILY_RETENTION = 7;
const WEEKLY_RETENTION = 4;
const MANUAL_RETENTION = 5;
const QUARANTINE_RETENTION = 2;
const RECOVERY_BASE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const RECOVERY_REDO_LIMIT = 64 * 1024 * 1024;

function backupDirectory(repository) {
    return path.join(repository.userRoot, 'backups', 'user-state');
}

function backupDirectoryForRoot(userRoot) {
    return path.join(userRoot, 'backups', 'user-state');
}

function safeBackupName(name) {
    const base = path.basename(String(name || ''));
    if (!base || base !== name || !base.endsWith('.sqlite3')) throw new TypeError('Invalid backup name.');
    return base;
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

function coveredSequence(database) {
    const exists = database.prepare(`SELECT 1 FROM sqlite_master
        WHERE type = 'table' AND name = 'user_commit_ledger'`).get();
    return exists ? Number(database.prepare(`SELECT coalesce(max(sequence), 0) AS sequence
        FROM user_commit_ledger`).get()?.sequence || 0) : 0;
}

function checksumFile(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function readVerifiedCoverage(databasePath) {
    try {
        const coverage = JSON.parse(fs.readFileSync(`${databasePath}.coverage.json`, 'utf8'));
        if (coverage.database !== path.basename(databasePath)
            || coverage.databaseChecksum !== checksumFile(databasePath)) return null;
        return coverage;
    } catch {
        return null;
    }
}

export async function verifyDatabaseFile(filePath) {
    const database = new DatabaseSync(filePath, { readOnly: true, allowExtension: false });
    try {
        const rows = database.prepare('PRAGMA quick_check').all();
        const healthy = rows.every(row => Object.values(row)[0] === 'ok');
        return { healthy, results: rows.map(row => Object.values(row)[0]) };
    } finally {
        database.close();
        const walPath = `${filePath}-wal`;
        const shmPath = `${filePath}-shm`;
        if (!fs.existsSync(walPath) || fs.statSync(walPath).size === 0) {
            fs.rmSync(walPath, { force: true });
            fs.rmSync(shmPath, { force: true });
        }
    }
}

export async function createDatabaseBackup(repository, kind = 'manual', now = new Date()) {
    const directory = backupDirectory(repository);
    fs.mkdirSync(directory, { recursive: true });
    const suffix = kind === 'daily' ? dateStamp(now)
        : kind === 'weekly' ? weekStamp(now)
            : now.toISOString().replace(/[:.]/g, '-');
    const name = `user-state-${kind}-${suffix}.sqlite3`;
    const destination = path.join(directory, name);
    repository.database.exec('PRAGMA wal_checkpoint(FULL)');
    const created = !fs.existsSync(destination);
    if (created) await backup(repository.database, destination);
    const verification = await verifyDatabaseFile(destination);
    if (!verification.healthy) {
        fs.rmSync(destination, { force: true });
        throw new Error('The database backup failed verification.');
    }
    const coveragePath = `${destination}.coverage.json`;
    let coverage = readVerifiedCoverage(destination);
    if (!coverage) {
        // Coverage belongs to the bytes in the backup, never to the current live
        // database.  In particular, a missing sidecar for an existing daily or
        // weekly backup must not make that older snapshot claim newer commits.
        const snapshot = new DatabaseSync(destination, { readOnly: true, allowExtension: false });
        let sequence;
        try {
            sequence = coveredSequence(snapshot);
        } finally {
            snapshot.close();
        }
        coverage = { version: 1, database: name, sequence,
            databaseChecksum: checksumFile(destination), verifiedAt: Date.now() };
        fs.writeFileSync(coveragePath, JSON.stringify(coverage), { encoding: 'utf8', flush: true });
    }
    pruneBackups(directory, 'daily', DAILY_RETENTION);
    pruneBackups(directory, 'weekly', WEEKLY_RETENTION);
    pruneBackups(directory, 'manual', MANUAL_RETENTION);
    pruneRecoveryCoveredByTwoBackups(repository.userRoot, directory);
    return { name, createdAt: fs.statSync(destination).birthtimeMs, size: fs.statSync(destination).size,
        verification, coverage };
}

function pruneRecoveryCoveredByTwoBackups(userRoot, directory) {
    const sequences = fs.readdirSync(directory).filter(name => name.endsWith('.sqlite3'))
        .map(name => readVerifiedCoverage(path.join(directory, name)))
        .filter(Boolean).map(item => Number(item.sequence)).filter(value => value >= 0).sort((a, b) => b - a);
    if (sequences.length >= 2) pruneRegisteredRecoveryLog(userRoot, sequences[1]);
}

function pruneBackups(directory, kind, retention) {
    const files = fs.readdirSync(directory)
        .filter(name => name.startsWith(`user-state-${kind}-`) && name.endsWith('.sqlite3'))
        .map(name => ({ name, mtime: fs.statSync(path.join(directory, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    for (const file of files.slice(retention)) {
        const target = path.join(directory, file.name);
        fs.rmSync(target, { force: true });
        fs.rmSync(`${target}.coverage.json`, { force: true });
    }
}

export function listDatabaseBackups(repository) {
    return listDatabaseBackupsForUserRoot(repository.userRoot);
}

export function listDatabaseBackupsForUserRoot(userRoot) {
    const directory = backupDirectoryForRoot(userRoot);
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory).filter(name => name.endsWith('.sqlite3')).map(name => {
        const stat = fs.statSync(path.join(directory, name));
        return { name, size: stat.size, createdAt: stat.birthtimeMs, modifiedAt: stat.mtimeMs };
    }).sort((a, b) => b.modifiedAt - a.modifiedAt);
}

export async function verifyNamedBackup(repository, name) {
    return verifyNamedBackupForUserRoot(repository.userRoot, name);
}

export async function verifyNamedBackupForUserRoot(userRoot, name) {
    const filePath = path.join(backupDirectoryForRoot(userRoot), safeBackupName(name));
    if (!fs.existsSync(filePath)) return null;
    return verifyDatabaseFile(filePath);
}

export function resolveNamedBackup(repository, name) {
    const filePath = path.join(backupDirectory(repository), safeBackupName(name));
    if (!fs.existsSync(filePath)) return null;
    return filePath;
}

export async function restoreDatabaseBackup(userRoot, name, closeRepository) {
    const backupPath = path.join(backupDirectoryForRoot(userRoot), safeBackupName(name));
    if (!fs.existsSync(backupPath)) return null;
    const verification = await verifyDatabaseFile(backupPath);
    if (!verification.healthy) throw new Error('The selected backup is corrupt.');

    closeRepository(userRoot);
    const databasePath = userStateDatabasePath(userRoot);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantineDirectory = path.join(userRoot, 'backups', 'user-state-quarantine', timestamp);
    fs.mkdirSync(quarantineDirectory, { recursive: true });
    const existingFiles = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`].filter(file => fs.existsSync(file));
    for (const file of existingFiles) fs.renameSync(file, path.join(quarantineDirectory, path.basename(file)));
    try {
        fs.copyFileSync(backupPath, databasePath, fs.constants.COPYFILE_EXCL);
        const installedVerification = await verifyDatabaseFile(databasePath);
        if (!installedVerification.healthy) throw new Error('The restored database failed verification.');
        pruneQuarantines(path.join(userRoot, 'backups', 'user-state-quarantine'));
        return { restored: name, quarantineDirectory, verification: installedVerification };
    } catch (error) {
        fs.rmSync(databasePath, { force: true });
        for (const file of existingFiles) {
            const quarantined = path.join(quarantineDirectory, path.basename(file));
            if (fs.existsSync(quarantined)) fs.renameSync(quarantined, file);
        }
        throw error;
    }
}

function pruneQuarantines(directory) {
    if (!fs.existsSync(directory)) return;
    const items = fs.readdirSync(directory, { withFileTypes: true })
        .filter(item => item.isDirectory())
        .map(item => ({ name: item.name, modifiedAt: fs.statSync(path.join(directory, item.name)).mtimeMs }))
        .sort((a, b) => b.modifiedAt - a.modifiedAt);
    for (const item of items.slice(QUARANTINE_RETENTION)) {
        fs.rmSync(path.join(directory, item.name), { recursive: true, force: true });
    }
}

export async function createScheduledBackups(repository, now = new Date()) {
    await createDatabaseBackup(repository, 'daily', now);
    await createDatabaseBackup(repository, 'weekly', now);
    await maintainRecoveryBases(repository);
    return dateStamp(now);
}

export async function maintainScheduledBackups(repository, lastBackupDay, now = new Date()) {
    if (lastBackupDay !== dateStamp(now)) return createScheduledBackups(repository, now);
    await maintainRecoveryBases(repository);
    return lastBackupDay;
}

export async function maintainRecoveryBases(repository) {
    const redoPath = path.join(repository.userRoot, 'backups', 'user-state-recovery', 'current.redo');
    const directory = backupDirectory(repository);
    fs.mkdirSync(directory, { recursive: true });
    const slots = ['a', 'b'].map(slot => path.join(directory, `user-state-recovery-base-${slot}.sqlite3`));
    const latest = slots.filter(file => fs.existsSync(`${file}.coverage.json`))
        .map(file => {
            try { return Number(JSON.parse(fs.readFileSync(`${file}.coverage.json`, 'utf8')).verifiedAt || 0); }
            catch { return 0; }
        }).sort((a, b) => b - a)[0] || 0;
    const redoBytes = fs.existsSync(redoPath) ? fs.statSync(redoPath).size : 0;
    if (redoBytes < RECOVERY_REDO_LIMIT && Date.now() - latest < RECOVERY_BASE_MAX_AGE_MS) return { refreshed: false };

    repository.database.exec('PRAGMA wal_checkpoint(FULL)');
    const coverages = [];
    for (const destination of slots) {
        const temporary = `${destination}.tmp`;
        fs.rmSync(temporary, { force: true });
        await backup(repository.database, temporary);
        const verification = await verifyDatabaseFile(temporary);
        if (!verification.healthy) throw new Error('A recovery base failed verification.');
        const snapshot = new DatabaseSync(temporary, { readOnly: true });
        let sequence;
        try {
            sequence = coveredSequence(snapshot);
        } finally { snapshot.close(); }
        const coverage = { version: 1, database: path.basename(destination), sequence,
            databaseChecksum: crypto.createHash('sha256').update(fs.readFileSync(temporary)).digest('hex'),
            verifiedAt: Date.now() };
        fs.rmSync(destination, { force: true });
        fs.renameSync(temporary, destination);
        fs.writeFileSync(`${destination}.coverage.json`, JSON.stringify(coverage), { encoding: 'utf8', flush: true });
        coverages.push(coverage);
    }
    pruneRegisteredRecoveryLog(repository.userRoot, Math.min(...coverages.map(item => item.sequence)));
    return { refreshed: true, coveredSequence: Math.min(...coverages.map(item => item.sequence)) };
}
