import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import _ from 'lodash';
import bytes from 'bytes';

import { getConfigValue } from '../util.js';
import { getAllUserHandles, getUserDirectories } from '../users.js';
import { getFileNameValidationFunction } from '../middleware/validateFileName.js';
import { createDatabaseBackup, createScheduledBackups, listDatabaseBackups } from '../app-state/backup.js';
import { DOCUMENT_TYPES, SINGLETON_DOCUMENT_KEY } from '../app-state/document-types.js';
import { AppStateError } from '../app-state/errors.js';
import { getAppStateRepository } from '../app-state/registry.js';
import { getLorebookRepository } from '../lorebooks/registry.js';
import { createLorebookBackup, createScheduledLorebookBackups } from '../lorebooks/backup.js';

const ENABLE_EXTENSIONS = !!getConfigValue('extensions.enabled', true, 'boolean');
const ENABLE_EXTENSIONS_AUTO_UPDATE = !!getConfigValue('extensions.autoUpdate', true, 'boolean');
const ENABLE_ACCOUNTS = !!getConfigValue('enableUserAccounts', false, 'boolean');
const ENABLE_REQUEST_COMPRESSION = !!getConfigValue('performance.requestCompression.enabled', false, 'boolean');
const REQUEST_COMPRESSION_MIN = bytes.parse(getConfigValue('performance.requestCompression.minPayloadSize', '256kb'));
const REQUEST_COMPRESSION_MAX = bytes.parse(getConfigValue('performance.requestCompression.maxPayloadSize', '8mb'));
const REQUEST_COMPRESSION_TIMEOUT = Number(getConfigValue('performance.requestCompression.timeout', 3000, 'number'));

// 10 minutes
const AUTOSAVE_INTERVAL = 10 * 60 * 1000;

/**
 * Map of functions to trigger database backups for a user.
 * @type {Map<string, function>}
 */
const AUTOSAVE_FUNCTIONS = new Map();

/**
 * Triggers autosave for a user every 10 minutes.
 * @param {string} handle User handle
 * @returns {void}
 */
function triggerAutoSave(handle) {
    if (!AUTOSAVE_FUNCTIONS.has(handle)) {
        const throttledAutoSave = _.throttle(async () => {
            try {
                const repository = getAppStateRepository(getUserDirectories(handle).root);
                const lorebookRepository = getLorebookRepository(getUserDirectories(handle).root);
                await createDatabaseBackup(repository, 'daily');
                await createLorebookBackup(lorebookRepository, 'daily');
            } catch (error) {
                console.error('[App State] Scheduled backup failed:', error);
            }
        }, AUTOSAVE_INTERVAL);
        AUTOSAVE_FUNCTIONS.set(handle, throttledAutoSave);
    }

    const functionToCall = AUTOSAVE_FUNCTIONS.get(handle);
    if (functionToCall && typeof functionToCall === 'function') {
        functionToCall();
    }
}

/**
 * Reads and parses files from a directory.
 * @param {string} directoryPath Path to the directory
 * @param {string} fileExtension File extension
 * @returns {Array} Parsed files
 */
function readAndParseFromDirectory(directoryPath, fileExtension = '.json') {
    const files = fs
        .readdirSync(directoryPath)
        .filter(x => path.parse(x).ext == fileExtension)
        .sort();

    const parsedFiles = [];

    files.forEach(item => {
        try {
            const file = fs.readFileSync(path.join(directoryPath, item), 'utf-8');
            parsedFiles.push(fileExtension == '.json' ? JSON.parse(file) : file);
        } catch {
            // skip
        }
    });

    return parsedFiles;
}

/**
 * Gets a sort function for sorting strings.
 * @param {*} _
 * @returns {(a: string, b: string) => number} Sort function
 */
function sortByName(_) {
    return (a, b) => a.localeCompare(b);
}

function readPresetsFromDirectory(directoryPath, options = {}) {
    const {
        sortFunction,
        removeFileExtension = false,
        fileExtension = '.json',
    } = options;

    const files = fs.readdirSync(directoryPath).sort(sortFunction).filter(x => path.parse(x).ext == fileExtension);
    const fileContents = [];
    const fileNames = [];

    files.forEach(item => {
        try {
            const file = fs.readFileSync(path.join(directoryPath, item), 'utf8');
            JSON.parse(file);
            fileContents.push(file);
            fileNames.push(removeFileExtension ? item.replace(/\.[^/.]+$/, '') : item);
        } catch {
            // skip
            console.warn(`${item} is not a valid JSON`);
        }
    });

    return { fileContents, fileNames };
}

function sendAppStateError(response, error) {
    const status = error instanceof AppStateError ? error.status : 500;
    if (status >= 500) console.error('[Settings]', error);
    response.status(status).json({ error: error.message, code: error.code || 'SETTINGS_SAVE_FAILED', details: error.details });
}

export const router = express.Router();

router.post('/save', function (request, response) {
    try {
        const repository = getAppStateRepository(request.user.directories.root);
        const result = repository.commitDocument({
            type: DOCUMENT_TYPES.NATIVE_SETTINGS,
            key: SINGLETON_DOCUMENT_KEY,
            value: request.body.settings,
            expectedRevision: request.body.expectedRevision,
            mutationId: request.body.mutationId,
        });
        triggerAutoSave(request.user.profile.handle);
        response.json(result);
    } catch (err) {
        sendAppStateError(response, err);
    }
});

// Wintermute's code
router.post('/get', (request, response) => {
    let settingsDocument;
    try {
        const repository = getAppStateRepository(request.user.directories.root);
        settingsDocument = repository.getDocument(DOCUMENT_TYPES.NATIVE_SETTINGS, SINGLETON_DOCUMENT_KEY);
        if (!settingsDocument) throw new Error('Native settings document is missing.');
    } catch (e) {
        return sendAppStateError(response, e);
    }

    // NovelAI Settings
    const { fileContents: novelai_settings, fileNames: novelai_setting_names }
        = readPresetsFromDirectory(request.user.directories.novelAI_Settings, {
            sortFunction: sortByName(request.user.directories.novelAI_Settings),
            removeFileExtension: true,
        });

    // OpenAI Settings
    const { fileContents: openai_settings, fileNames: openai_setting_names }
        = readPresetsFromDirectory(request.user.directories.openAI_Settings, {
            sortFunction: sortByName(request.user.directories.openAI_Settings), removeFileExtension: true,
        });

    // TextGenerationWebUI Settings
    const { fileContents: textgenerationwebui_presets, fileNames: textgenerationwebui_preset_names }
        = readPresetsFromDirectory(request.user.directories.textGen_Settings, {
            sortFunction: sortByName(request.user.directories.textGen_Settings), removeFileExtension: true,
        });

    //Kobold
    const { fileContents: koboldai_settings, fileNames: koboldai_setting_names }
        = readPresetsFromDirectory(request.user.directories.koboldAI_Settings, {
            sortFunction: sortByName(request.user.directories.koboldAI_Settings), removeFileExtension: true,
        });

    const world_names = getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
        .listBooks().map(book => book.name);

    const themes = readAndParseFromDirectory(request.user.directories.themes);
    const movingUIPresets = readAndParseFromDirectory(request.user.directories.movingUI);
    const quickReplyPresets = readAndParseFromDirectory(request.user.directories.quickreplies);

    const instruct = readAndParseFromDirectory(request.user.directories.instruct);
    const context = readAndParseFromDirectory(request.user.directories.context);
    const sysprompt = readAndParseFromDirectory(request.user.directories.sysprompt);
    const reasoning = readAndParseFromDirectory(request.user.directories.reasoning);

    response.send({
        settings: JSON.stringify(settingsDocument.value),
        settingsRevision: settingsDocument.revision,
        settingsChecksum: settingsDocument.checksum,
        koboldai_settings,
        koboldai_setting_names,
        world_names,
        novelai_settings,
        novelai_setting_names,
        openai_settings,
        openai_setting_names,
        textgenerationwebui_presets,
        textgenerationwebui_preset_names,
        themes,
        movingUIPresets,
        quickReplyPresets,
        instruct,
        context,
        sysprompt,
        reasoning,
        enable_extensions: ENABLE_EXTENSIONS,
        enable_extensions_auto_update: ENABLE_EXTENSIONS_AUTO_UPDATE,
        enable_accounts: ENABLE_ACCOUNTS,
        request_compression: {
            enabled: ENABLE_REQUEST_COMPRESSION,
            minPayloadSize: REQUEST_COMPRESSION_MIN || 0,
            maxPayloadSize: REQUEST_COMPRESSION_MAX || 0,
            timeout: REQUEST_COMPRESSION_TIMEOUT || 0,
        },
    });
});

router.post('/get-snapshots', async (request, response) => {
    try {
        const snapshots = listDatabaseBackups(getAppStateRepository(request.user.directories.root));
        response.json(snapshots.map(item => ({ date: item.createdAt, name: item.name, size: item.size })));
    } catch (error) {
        sendAppStateError(response, error);
    }
});

router.post('/load-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    response.status(410).json({ error: 'Database backups are restored only from the App State recovery screen.' });
});

router.post('/make-snapshot', async (request, response) => {
    try {
        const repository = getAppStateRepository(request.user.directories.root);
        const lorebookRepository = getLorebookRepository(request.user.directories.root);
        await createDatabaseBackup(repository, 'manual');
        await createLorebookBackup(lorebookRepository, 'manual');
        response.sendStatus(204);
    } catch (error) {
        sendAppStateError(response, error);
    }
});

router.post('/restore-snapshot', getFileNameValidationFunction('name'), async (request, response) => {
    response.status(410).json({ error: 'Database backups are restored only from the App State recovery screen.' });
});

/**
 * Initializes the settings endpoint
 */
export async function init() {
    for (const handle of await getAllUserHandles()) {
        const repository = getAppStateRepository(getUserDirectories(handle).root);
        const lorebookRepository = getLorebookRepository(getUserDirectories(handle).root);
        await createScheduledBackups(repository);
        await createScheduledLorebookBackups(lorebookRepository);
    }
}
