import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ChatStateRepository } from '../chat-state/repository.js';
import { userStateDatabasePath } from './paths.js';

const QUARANTINE_RETENTION = 2;

function checksum(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function quickCheck(filePath) {
    const database = new DatabaseSync(filePath, { readOnly: true, allowExtension: false });
    try {
        return database.prepare('PRAGMA quick_check').all().every(row => Object.values(row)[0] === 'ok');
    } finally { database.close(); }
}

function verifiedBases(userRoot) {
    const directory = path.join(userRoot, 'backups', 'user-state');
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory).filter(name => /^user-state-(?:(daily|weekly|manual)-.*|recovery-base-[ab])\.sqlite3$/.test(name))
        .map(name => {
            const filePath = path.join(directory, name);
            const coveragePath = `${filePath}.coverage.json`;
            try {
                const coverage = JSON.parse(fs.readFileSync(coveragePath, 'utf8'));
                if (coverage.database !== name || coverage.databaseChecksum !== checksum(filePath) || !quickCheck(filePath)) return null;
                return { name, filePath, coverage, modifiedAt: fs.statSync(filePath).mtimeMs };
            } catch { return null; }
        }).filter(Boolean).sort((a, b) => b.coverage.sequence - a.coverage.sequence || b.modifiedAt - a.modifiedAt);
}

function pruneQuarantines(directory) {
    if (!fs.existsSync(directory)) return;
    const items = fs.readdirSync(directory, { withFileTypes: true }).filter(item => item.isDirectory())
        .map(item => ({ name: item.name, mtime: fs.statSync(path.join(directory, item.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
    for (const item of items.slice(QUARANTINE_RETENTION)) {
        fs.rmSync(path.join(directory, item.name), { recursive: true, force: true });
    }
}

/** Restores a verified base and replays only fsynced COMMITTED recovery changesets. */
export function recoverUserStateDatabase(directories) {
    const bases = verifiedBases(directories.root);
    if (!bases.length) throw new Error('No verified user-state recovery base is available.');
    const destination = userStateDatabasePath(directories.root);
    const temporary = `${destination}.recovering`;
    fs.rmSync(temporary, { force: true });
    fs.copyFileSync(bases[0].filePath, temporary, fs.constants.COPYFILE_EXCL);
    let repository;
    try {
        repository = new ChatStateRepository(directories, { databasePath: temporary,
            importExisting: false, reconcileProjections: false });
        repository.assertHealthy();
        repository.database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        repository.close();
        repository = null;
        if (!quickCheck(temporary)) throw new Error('The replayed recovery database failed quick_check.');
    } catch (error) {
        try { repository?.close(); } catch { /* already closed */ }
        fs.rmSync(temporary, { force: true });
        throw error;
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const quarantineRoot = path.join(directories.root, 'backups', 'user-state-quarantine');
    const quarantine = path.join(quarantineRoot, stamp);
    fs.mkdirSync(quarantine, { recursive: true });
    for (const filePath of [destination, `${destination}-wal`, `${destination}-shm`]) {
        if (fs.existsSync(filePath)) fs.renameSync(filePath, path.join(quarantine, path.basename(filePath)));
    }
    fs.renameSync(temporary, destination);
    pruneQuarantines(quarantineRoot);
    return { recoveredFrom: bases[0].name, coveredSequence: bases[0].coverage.sequence, quarantine };
}
