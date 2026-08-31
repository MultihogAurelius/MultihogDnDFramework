import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { AppStateRepository } from '../src/app-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';

const REQUIRED_USER = 'default-user';
const CONTENT_DIRECTORIES = Object.freeze([
    'assets',
    'backgrounds',
    'backups',
    'characters',
    'chats',
    'group chats',
    'groups',
    'rpg-tracker',
    'thumbnails',
    'User Avatars',
    'vectors',
    'worlds',
]);
const USER_CONTENT_DIRECTORIES = Object.freeze([
    'user/app-state',
    'user/app-state-legacy',
    'user/backups',
    'user/files',
    'user/images',
    'user/workflows',
]);
const CONTENT_FILES = Object.freeze([
    'image-metadata.json',
    'stats.json',
    'app-state.sqlite3',
    'app-state.sqlite3-wal',
    'app-state.sqlite3-shm',
    'lorebooks.sqlite3',
    'lorebooks.sqlite3-wal',
    'lorebooks.sqlite3-shm',
]);
const USER_CONTENT_FILE_PATTERNS = Object.freeze([
    /^state(?:\..+)?\.json$/i,
    /^chat_.+\.jsonl$/i,
    /^settings_.+\.json$/i,
]);
const ROOT_CONTENT_FILE_PATTERNS = Object.freeze([
    /^settings\.json\..+\.bak$/i,
    /^app-state\..+\.bak$/i,
]);

function emptyLike(value, fallback = {}) {
    return Array.isArray(value) ? [] : (value && typeof value === 'object' ? {} : fallback);
}

export function scrubNativeSettings(value) {
    const next = structuredClone(value && typeof value === 'object' ? value : {});
    next.active_character = '';
    next.active_group = null;
    next.user_avatar = '';
    next.background = {};
    next.tags = [];
    next.tag_map = {};

    next.world_info_settings = next.world_info_settings && typeof next.world_info_settings === 'object'
        ? next.world_info_settings
        : {};
    next.world_info_settings.world_info = next.world_info_settings.world_info
        && typeof next.world_info_settings.world_info === 'object'
        ? next.world_info_settings.world_info
        : {};
    next.world_info_settings.world_info.globalSelect = [];

    next.power_user = next.power_user && typeof next.power_user === 'object' ? next.power_user : {};
    next.power_user.personas = {};
    next.power_user.persona_descriptions = {};
    next.power_user.default_persona = null;
    next.power_user.persona_description = '';
    next.power_user.persona_description_lorebook = '';

    next.extension_settings = next.extension_settings && typeof next.extension_settings === 'object'
        ? next.extension_settings
        : {};
    delete next.extension_settings.rpg_tracker;
    delete next.extension_settings.lorebook_agent;
    for (const key of ['attachments', 'character_attachments', 'disabled_attachments', 'gallery']) {
        next.extension_settings[key] = emptyLike(next.extension_settings[key]);
    }
    return next;
}

export function scrubMultihogGlobal(value) {
    const next = structuredClone(value && typeof value === 'object' ? value : {});
    const arrays = [
        'activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'lastKeywordTriggeredKeys',
        'pinnedRouterKeys', 'routerHistory', 'routerLog', 'memoHistory', 'dungeonMapHistory',
        'quests', 'combatDefeatedUi', 'campaignBooks', 'lorebookFilter', 'mapEvolutionSelectedRoots',
    ];
    const objects = [
        'chatStates', 'customPortraits', 'customLocationImages', 'npcRelationshipValues',
        'npcRelationshipLog', 'worldStates', 'worldProgressionLocationLastAdvanced',
        'mapEvolutionLastFiredBySite', 'mapEvolutionBacklogBySite', 'mapEvolutionThreadsBySite',
        'mapEvolutionWorldReportApplications', 'mapEvolutionIntervalHoursBySite', '_gsSlotLastInjections',
    ];
    const strings = [
        'currentMemo', 'lastDelta', 'prevMemo1', 'prevMemo2', 'routerCampaignPrefix',
        'routerCampaignPrefixOverride', 'routerCampaignPrefixOverrideAnchorChatId',
        'worldProgressionLastFiredPeriodLabel', 'worldProgressionSkeletonAtmosphereSummary',
        'lastImmersionSceneArtPath', 'mapUpdaterLastSiteRoot', 'mapUpdaterPendingExitRoot',
        'mapEvolutionLastSiteRoot', 'mapEvolutionPendingExitRoot',
    ];
    for (const key of [...arrays, ...objects, ...strings, 'npcLibrary', 'characterCreatorDraft',
        '_customLibraryLastInjection', 'playerCharacter', 'dungeonReality', 'adventureCompanion',
        'historyIndex', 'worldProgressionLastFiredAtMinutes', 'routerLastRunChatLength', 'routerLastRunAt',
        'mapUpdaterLastRunChatLength', 'mapUpdaterLastRunAt', 'lastImmersionSceneArtChatLen',
        'pcCharacterBlockSeeded', 'routerWatermarkBaselinePending']) delete next[key];
    return next;
}

function parseArguments(argv) {
    const options = { execute: false, user: '', confirm: '', dataRoot: path.resolve('data') };
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if (argument === '--execute') options.execute = true;
        else if (argument === '--user') options.user = argv[++index] || '';
        else if (argument === '--confirm') options.confirm = argv[++index] || '';
        else if (argument === '--data-root') options.dataRoot = path.resolve(argv[++index] || '');
        else throw new TypeError(`Unknown argument: ${argument}`);
    }
    return options;
}

function assertNoReparsePoints(target, root) {
    if (!fs.existsSync(target)) return;
    const pending = [target];
    while (pending.length) {
        const current = pending.pop();
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error(`Refusing reparse point: ${current}`);
        if (!stat.isDirectory()) continue;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const child = path.join(current, entry.name);
            assertInsideRoot(child, root);
            pending.push(child);
        }
    }
}

function assertInsideRoot(target, root) {
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error(`Deletion target is not an allowlisted child of the user root: ${target}`);
    }
}

function resolveExistingPath(target) {
    return fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
}

function collectPatternFiles(directory, patterns) {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && patterns.some(pattern => pattern.test(entry.name)))
        .map(entry => path.join(directory, entry.name));
}

export function buildResetPlan({ dataRoot, user }) {
    if (user !== REQUIRED_USER) throw new Error(`This reset is restricted to --user ${REQUIRED_USER}.`);
    if (!fs.existsSync(dataRoot)) throw new Error(`Configured data root does not exist: ${dataRoot}`);
    const resolvedDataRoot = resolveExistingPath(dataRoot);
    const intendedUserRoot = path.resolve(resolvedDataRoot, REQUIRED_USER);
    if (!fs.existsSync(intendedUserRoot)) throw new Error(`User root does not exist: ${intendedUserRoot}`);
    const resolvedUserRoot = resolveExistingPath(intendedUserRoot);
    if (path.normalize(resolvedUserRoot) !== path.normalize(intendedUserRoot)) {
        throw new Error(`Resolved user root does not equal the intended ${REQUIRED_USER} directory.`);
    }
    if (fs.lstatSync(intendedUserRoot).isSymbolicLink()) throw new Error('The user root cannot be a symlink or junction.');

    const deletionTargets = [
        ...CONTENT_DIRECTORIES.map(relative => path.join(resolvedUserRoot, relative)),
        ...USER_CONTENT_DIRECTORIES.map(relative => path.join(resolvedUserRoot, relative)),
        ...CONTENT_FILES.map(relative => path.join(resolvedUserRoot, relative)),
        ...collectPatternFiles(resolvedUserRoot, ROOT_CONTENT_FILE_PATTERNS),
        ...collectPatternFiles(path.join(resolvedUserRoot, 'user'), USER_CONTENT_FILE_PATTERNS),
    ].map(target => path.resolve(target));

    for (const target of deletionTargets) {
        assertInsideRoot(target, resolvedUserRoot);
        if (fs.existsSync(target)) {
            const resolvedTarget = resolveExistingPath(target);
            assertInsideRoot(resolvedTarget, resolvedUserRoot);
            if (path.normalize(resolvedTarget) !== path.normalize(target)) {
                throw new Error(`Deletion target resolves elsewhere: ${target} -> ${resolvedTarget}`);
            }
            assertNoReparsePoints(target, resolvedUserRoot);
        }
    }

    const targetSet = new Set(deletionTargets.map(target => path.normalize(target).toLowerCase()));
    const preservationTargets = fs.readdirSync(resolvedUserRoot)
        .map(name => path.join(resolvedUserRoot, name))
        .filter(target => !targetSet.has(path.normalize(target).toLowerCase()))
        .sort((a, b) => a.localeCompare(b));

    return {
        dataRoot: resolvedDataRoot,
        userRoot: resolvedUserRoot,
        deletionTargets: [...new Set(deletionTargets)].sort((a, b) => a.localeCompare(b)),
        preservationTargets,
    };
}

function printPlan(plan, execute) {
    console.log(execute ? 'EXECUTION MANIFEST' : 'DRY-RUN MANIFEST');
    console.log(`Data root: ${plan.dataRoot}`);
    console.log(`User root: ${plan.userRoot}`);
    console.log('\nDELETE:');
    for (const target of plan.deletionTargets) console.log(`  ${target}${fs.existsSync(target) ? '' : ' (absent)'}`);
    console.log('\nPRESERVE:');
    for (const target of plan.preservationTargets) console.log(`  ${target}`);
    console.log('  user-state.sqlite3: native-settings/current and multihog-global/current, scrubbed');
    console.log('  content.log (prevents bundled content reseeding)');
}

function checksum(payload) {
    return crypto.createHash('sha256').update(payload).digest('hex');
}

function updateDocument(database, type, scrubber, now) {
    const row = database.prepare(`SELECT revision, payload FROM documents
        WHERE document_type = ? AND document_key = 'current'`).get(type);
    if (!row) throw new Error(`Required ${type}/current document is missing.`);
    const payload = JSON.stringify(scrubber(JSON.parse(row.payload)));
    database.prepare(`UPDATE documents SET revision = revision + 1, payload = ?, checksum = ?,
        mutation_id = ?, updated_at = ? WHERE document_type = ? AND document_key = 'current'`)
        .run(payload, checksum(payload), `content-reset:${now}:${type}`, now, type);
}

function acquireDatabase(databasePath, required) {
    if (!fs.existsSync(databasePath)) {
        if (required) throw new Error(`Required database is missing: ${databasePath}`);
        return null;
    }
    const database = new DatabaseSync(databasePath, { timeout: 5000, allowExtension: false });
    database.exec('PRAGMA busy_timeout = 5000');
    database.exec('PRAGMA foreign_keys = ON');
    try {
        database.exec('BEGIN EXCLUSIVE');
    } catch (error) {
        database.close();
        throw new Error(`Database is in use; close the server and repositories before reset: ${databasePath}. ${error.message}`);
    }
    return database;
}

function tableExists(database, table) {
    return Boolean(database.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table));
}

function deleteTable(database, table, where = '', values = []) {
    if (!tableExists(database, table)) return;
    database.prepare(`DELETE FROM ${table}${where ? ` WHERE ${where}` : ''}`).run(...values);
}

function scrubAppState(database) {
    const now = Date.now();
    try {
        // Child rows first. This list intentionally covers both the Stage 1B
        // split schema and the Stage 1C unified schema.
        for (const table of [
            'chat_stream_drafts', 'chat_messages', 'chat_owner_state', 'chat_projection_tombstones',
            'chat_migration_issues', 'chat_migration_manifests', 'chat_mutation_receipts', 'chats', 'chat_owners',
            'entry_keywords', 'scope_books', 'scope_state', 'lore_change_sets', 'mutation_receipts',
            'projection_tombstones', 'entries', 'lorebooks', 'campaign_history', 'campaign_redo',
            'history_blobs', 'write_receipts', 'checkpoints', 'user_commit_ledger',
        ]) deleteTable(database, table);
        deleteTable(database, 'documents', 'document_type = ?', ['multihog-campaign']);
        if (tableExists(database, 'app_metadata')) {
            // The unified/app/lore migration markers describe the authority and
            // must survive a content reset. Removing them makes the next startup
            // mistake a healthy settings-only database for an unfinished migration.
            database.prepare("DELETE FROM app_metadata WHERE key = 'chat-jsonl-import-v1'").run();
        }
        updateDocument(database, 'native-settings', scrubNativeSettings, now);
        updateDocument(database, 'multihog-global', scrubMultihogGlobal, now);
        database.exec('COMMIT');
    } catch (error) {
        try { database.exec('ROLLBACK'); } catch { /* already rolled back */ }
        throw error;
    }
    database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    database.exec('VACUUM');
    const quickCheck = database.prepare('PRAGMA quick_check').all().map(row => Object.values(row)[0]);
    if (!quickCheck.every(value => value === 'ok')) throw new Error(`user-state quick_check failed: ${quickCheck.join(', ')}`);
    return quickCheck;
}

async function createVerifiedSettingsBackup(userRoot) {
    const source = path.join(userRoot, 'user-state.sqlite3');
    const directory = path.join(userRoot, 'backups', 'user-state');
    const destination = path.join(directory, 'user-state-settings-only.sqlite3');
    fs.mkdirSync(directory, { recursive: true });
    const database = new DatabaseSync(source, { readOnly: true, allowExtension: false });
    try {
        await backup(database, destination);
    } finally {
        database.close();
    }
    const verification = new DatabaseSync(destination, { readOnly: true, allowExtension: false });
    try {
        const results = verification.prepare('PRAGMA quick_check').all().map(row => Object.values(row)[0]);
        if (!results.every(value => value === 'ok')) throw new Error(`Fresh backup quick_check failed: ${results.join(', ')}`);
    } finally {
        verification.close();
    }
    fs.rmSync(`${destination}-shm`, { force: true });
    fs.rmSync(`${destination}-wal`, { force: true });
    return destination;
}

export async function executeReset(plan) {
    const appStatePath = path.join(plan.userRoot, 'app-state.sqlite3');
    const userStatePath = path.join(plan.userRoot, 'user-state.sqlite3');
    const lorebookPath = path.join(plan.userRoot, 'lorebooks.sqlite3');
    const authorityPath = fs.existsSync(userStatePath) ? userStatePath : appStatePath;
    const appState = acquireDatabase(authorityPath, true);
    const lorebooks = acquireDatabase(lorebookPath, false);
    if (lorebooks) {
        lorebooks.exec('ROLLBACK');
        lorebooks.close();
    }

    let quickCheck;
    try {
        quickCheck = scrubAppState(appState);
    } finally {
        appState.close();
    }

    if (authorityPath !== userStatePath) {
        fs.copyFileSync(authorityPath, userStatePath, fs.constants.COPYFILE_EXCL);
    }
    const schema = new AppStateRepository(plan.userRoot, { databasePath: userStatePath });
    schema.close();
    const initialLore = new LorebookRepository(plan.userRoot, {
        databasePath: userStatePath,
        worldsDirectory: path.join(plan.userRoot, 'worlds'),
        importExisting: false,
    });
    initialLore.close();

    for (const target of plan.deletionTargets) {
        assertInsideRoot(target, plan.userRoot);
        if (!fs.existsSync(target)) continue;
        assertNoReparsePoints(target, plan.userRoot);
        fs.rmSync(target, { recursive: true, force: true });
    }

    const worldsDirectory = path.join(plan.userRoot, 'worlds');
    fs.mkdirSync(worldsDirectory, { recursive: true });
    const lorebookRepository = new LorebookRepository(plan.userRoot, {
        databasePath: userStatePath, worldsDirectory, importExisting: false,
    });
    const lorebookStatus = lorebookRepository.getStatus();
    lorebookRepository.assertHealthy();
    lorebookRepository.close();

    const projectionFiles = fs.readdirSync(worldsDirectory).filter(name => name.toLowerCase().endsWith('.json'));
    if (projectionFiles.length) throw new Error(`Lorebook projection directory is not empty: ${projectionFiles.join(', ')}`);
    const backupPath = await createVerifiedSettingsBackup(plan.userRoot);
    return { quickCheck, lorebookStatus, backupPath, projectionFiles };
}

export async function main(argv = process.argv.slice(2)) {
    const options = parseArguments(argv);
    const plan = buildResetPlan(options);
    printPlan(plan, options.execute);
    if (!options.execute) {
        console.log('\nDry run only. No files or database rows were changed.');
        return { dryRun: true, plan };
    }
    const requiredConfirmation = `PURGE-${REQUIRED_USER}-CONTENT`;
    if (options.confirm !== requiredConfirmation) {
        throw new Error(`Execution requires --confirm ${requiredConfirmation}.`);
    }
    const result = await executeReset(plan);
    console.log(`\nReset complete. Fresh verified backup: ${result.backupPath}`);
    return { dryRun: false, plan, result };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
    main().catch(error => {
        console.error(`Reset failed: ${error.message}`);
        process.exitCode = 1;
    });
}
