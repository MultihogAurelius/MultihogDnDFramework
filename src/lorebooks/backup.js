// Lorebooks now live in the unified user-state database. These compatibility
// aliases keep existing World Info recovery callers on the one backup system.
export {
    createDatabaseBackup as createLorebookBackup,
    createScheduledBackups as createScheduledLorebookBackups,
    listDatabaseBackupsForUserRoot as listLorebookBackupsForUserRoot,
    restoreDatabaseBackup as restoreLorebookBackup,
    verifyDatabaseFile as verifyLorebookDatabase,
    verifyNamedBackupForUserRoot as verifyNamedLorebookBackupForUserRoot,
} from '../app-state/backup.js';
