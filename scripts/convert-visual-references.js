#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { AppStateRepository } from '../src/app-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { setConfigFilePath } from '../src/util.js';
import { createDatabaseBackup } from '../src/app-state/backup.js';
import { inspectVisualReferenceConversion, convertVisualReferences, visualConversionManifest } from '../src/multihog/visual-reference-conversion.js';

const args = process.argv.slice(2);
const rootArgument = args.shift();
if (!rootArgument || args.some(arg => !['--execute', '--confirm', 'CONVERT-VISUAL-REFERENCES'].includes(arg))) {
    throw new Error('Usage: node scripts/convert-visual-references.js <user-root> [--execute --confirm CONVERT-VISUAL-REFERENCES]');
}
const execute = args.includes('--execute');
if (execute && args[args.indexOf('--confirm') + 1] !== 'CONVERT-VISUAL-REFERENCES') {
    throw new Error('Execution requires --confirm CONVERT-VISUAL-REFERENCES.');
}
const userRoot = fs.realpathSync(path.resolve(rootArgument));
const databasePath = path.join(userRoot, 'user-state.sqlite3');
if (!fs.existsSync(databasePath) || fs.lstatSync(databasePath).isSymbolicLink()) throw new Error('An existing non-symlink unified database is required.');
const reader = new DatabaseSync(databasePath, { readOnly: true, allowExtension: false });
let inspected;
try {
    reader.exec('BEGIN');
    if (reader.prepare('PRAGMA quick_check').all().some(row => Object.values(row)[0] !== 'ok')
        || reader.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Database integrity verification failed.');
    inspected = inspectVisualReferenceConversion({ database: reader, getStoredComponent(scope, id, component) {
        const row = reader.prepare('SELECT * FROM multihog_components WHERE scope_type=? AND scope_id=? AND component_name=?').get(scope, id, component);
        if (!row || crypto.createHash('sha256').update(row.payload).digest('hex') !== row.checksum) throw new Error('A stored component checksum failed.');
        const value = JSON.parse(row.payload);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('A stored component is malformed.');
        return { revision: row.revision, checksum: row.checksum, value };
    } });
    reader.exec('ROLLBACK');
} finally { reader.close(); }
console.log(JSON.stringify({ mode: execute ? 'execute' : 'dry-run', databasePath, ...inspected.summary }));
if (execute) {
    // Refuse an offline conversion while any local Node server is alive. This
    // intentionally fails closed if process inspection is unavailable.
    if (process.platform !== 'win32') throw new Error('Offline process verification is currently supported only on Windows.');
    const running = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "@(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match '(?i)(?:^|[\\s\"/\\\\])server\\.js(?:[\\s\"]|$)' } | ForEach-Object { $_.ProcessId }) -join ','"], { encoding: 'utf8', windowsHide: true }).trim();
    if (running) throw new Error('Close the Node server before executing visual conversion.');
    if (inspected.historical.length) throw new Error('Historical name-based visual effects require explicit conversion before execution.');
    const manifest = visualConversionManifest(inspected);
    const directories = { root: userRoot, chats: path.join(userRoot, 'chats'), groupChats: path.join(userRoot, 'group chats'),
        groups: path.join(userRoot, 'groups'), worlds: path.join(userRoot, 'worlds') };
    let app, lore, chats, repository;
    try {
        setConfigFilePath(fileURLToPath(new URL('../config.yaml', import.meta.url)));
        const { ChatStateRepository } = await import('../src/chat-state/repository.js');
        const { MultihogRepository } = await import('../src/multihog/repository.js');
        app = new AppStateRepository(userRoot);
        lore = new LorebookRepository(userRoot, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repository = new MultihogRepository(userRoot);
        const beforeBackup = await createDatabaseBackup(app, 'manual');
        if (!beforeBackup.verification.healthy) throw new Error('Pre-conversion backup verification failed.');
        const result = convertVisualReferences(repository, { mutationId: `visual-reference-conversion:${crypto.randomUUID()}`, expectedDocuments: manifest });
        if (repository.database.prepare('PRAGMA quick_check').all().some(row => Object.values(row)[0] !== 'ok')
            || repository.database.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Post-conversion verification failed. Keep the server stopped.');
        if (inspectVisualReferenceConversion(repository).summary.documents) throw new Error('Legacy visual maps remain. Keep the server stopped.');
        const afterBackup = await createDatabaseBackup(app, 'manual');
        console.log(JSON.stringify({ ...result, beforeBackup: beforeBackup.name, afterBackup: afterBackup.name, verified: true }));
    } finally { repository?.close(); chats?.close(); lore?.close(); app?.close(); }
}
