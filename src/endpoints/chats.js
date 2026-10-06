import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import process from 'node:process';

import express from 'express';
import sanitize from 'sanitize-filename';
import _ from 'lodash';
import { getChatStateRepository, getChatStateStatus } from '../chat-state/registry.js';
import { ChatStateError } from '../chat-state/errors.js';
import { getLorebookRepository } from '../lorebooks/registry.js';

import validateAvatarUrlMiddleware from '../middleware/validateFileName.js';
import {
    getConfigValue,
    humanizedDateTime,
    tryParse,
    generateTimestamp,
    removeOldBackups,
    formatBytes,
    tryWriteFileSync,
    tryReadFileSync,
    tryDeleteFile,
    readFirstLine,
} from '../util.js';

const isBackupEnabled = !!getConfigValue('backups.chat.enabled', true, 'boolean');
const maxTotalChatBackups = Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number'));
const throttleInterval = Number(getConfigValue('backups.chat.throttleInterval', 10_000, 'number'));
const checkIntegrity = !!getConfigValue('backups.chat.checkIntegrity', true, 'boolean');
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const CHAT_BACKUPS_PREFIX = 'chat_';

function sqliteChats(request) {
    return getChatStateRepository(request.user.directories);
}

function sendChatStateError(response, error) {
    const status = error instanceof ChatStateError ? error.status : 500;
    if (status >= 500) console.error('[Chats]', error);
    return response.status(status).json({
        error: error.message,
        code: error.code || 'CHAT_STATE_ERROR',
        details: error.details,
    });
}

function ownerFromBody(body = {}) {
    if (body.kind === 'group' || body.is_group || body.groupId || body.group_id) {
        return { kind: 'group', ownerKey: String(body.ownerKey || body.groupId || body.group_id || '') };
    }
    return {
        kind: 'character',
        ownerKey: String(body.ownerKey || body.avatar_url || '').replace(/\.png$/i, ''),
    };
}

/**
 * Builds a stable filename key for a chat's backups.
 * Non-ASCII characters are replaced with underscores, so names such as CJK ones
 * would all collapse to the same key and share one backup quota. A short hash of
 * the raw name keeps those keys distinct while ASCII names stay unchanged (#5780).
 * @param {string} name The name of the chat.
 * @returns {string} Sanitized filename key for the backup files.
 */
export function getBackupKey(name) {
    const sanitized = sanitize(name).replace(/[^a-z0-9]/gi, '_').toLowerCase();
    if (/[^\x20-\x7E]/.test(name)) {
        const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
        return `${sanitized}_${hash}`;
    }
    return sanitized;
}

/**
 * Saves a chat to the backups directory.
 * @param {string} directory The user's backup directory.
 * @param {string} name The name of the chat.
 * @param {string} data The serialized chat to save.
 * @param {string} backupPrefix The file prefix. Typically CHAT_BACKUPS_PREFIX.
 * @returns
 */
function backupChat(directory, name, data, backupPrefix = CHAT_BACKUPS_PREFIX) {
    try {
        if (!isBackupEnabled) { return; }
        if (!fs.existsSync(directory)) {
            console.error(`The chat couldn't be backed up because no directory exists at ${directory}!`);
        }
        name = getBackupKey(name);

        const backupFile = path.join(directory, `${backupPrefix}${name}_${generateTimestamp()}.jsonl`);

        tryWriteFileSync(backupFile, data);
        removeOldBackups(directory, `${backupPrefix}${name}_`);
        if (isNaN(maxTotalChatBackups) || maxTotalChatBackups < 0) {
            return;
        }
        removeOldBackups(directory, backupPrefix, maxTotalChatBackups);
    } catch (err) {
        console.error(`Could not backup chat for ${name}`, err);
    }
}

/**
 * @type {Map<string, import('lodash').DebouncedFunc<typeof backupChat>>}
 */
const backupFunctions = new Map();

/**
 * Gets a backup function for a user and chat.
 * Throttling is keyed per user and chat so that rapid saves in one chat cannot
 * swallow the throttled backup of another chat saved in the same window.
 * @param {string} handle User handle
 * @param {string} name The name of the chat, as passed to backupChat
 * @returns {typeof backupChat} Backup function
 */
function getBackupFunction(handle, name) {
    const key = `${handle} ${name}`;
    if (!backupFunctions.has(key)) {
        backupFunctions.set(key, _.throttle(backupChat, throttleInterval, { leading: true, trailing: true }));
    }
    return backupFunctions.get(key) || (() => { });
}

/**
 * Gets a preview message from a chat message string.
 * @param {string} [lastMessage] - The message to truncate
 * @returns {string} A truncated preview of the last message or empty string if no messages
 */
function getPreviewMessage(lastMessage) {
    const strlen = 400;

    if (!lastMessage) {
        return '';
    }

    return lastMessage.length > strlen
        ? '...' + lastMessage.substring(lastMessage.length - strlen)
        : lastMessage;
}

process.on('exit', () => {
    for (const func of backupFunctions.values()) {
        func.flush();
    }
});

/**
 * Imports a chat from Ooba's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string} Chat data
 */
function importOobaChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const arr of jsonData.data_visible) {
        if (arr[0]) {
            const userMessage = {
                name: userName,
                is_user: true,
                send_date: new Date().toISOString(),
                mes: arr[0],
                extra: {},
            };
            chat.push(userMessage);
        }
        if (arr[1]) {
            const charMessage = {
                name: characterName,
                is_user: false,
                send_date: new Date().toISOString(),
                mes: arr[1],
                extra: {},
            };
            chat.push(charMessage);
        }
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from Agnai's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Chat data
 * @returns {string} Chat data
 */
function importAgnaiChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.messages) {
        const isUser = !!message.userId;
        chat.push({
            name: isUser ? userName : characterName,
            is_user: isUser,
            send_date: new Date().toISOString(),
            mes: message.msg,
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from CAI Tools format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string[]} Converted data
 */
function importCAIChat(userName, characterName, jsonData) {
    /**
     * Converts the chat data to suitable format.
     * @param {object} history Imported chat data
     * @returns {object[]} Converted chat data
     */
    function convert(history) {
        const starter = {
            chat_metadata: {},
            user_name: 'unused',
            character_name: 'unused',
        };

        const historyData = history.msgs.map((msg) => ({
            name: msg.src.is_human ? userName : characterName,
            is_user: msg.src.is_human,
            send_date: new Date().toISOString(),
            mes: msg.text,
            extra: {},
        }));

        return [starter, ...historyData];
    }

    const newChats = (jsonData.histories.histories ?? []).map(history => newChats.push(convert(history).map(obj => JSON.stringify(obj)).join('\n')));
    return newChats;
}

/**
 * Imports a chat from Kobold Lite format.
 * @param {string} _userName User name
 * @param {string} _characterName Character name
 * @param {object} data JSON data
 * @returns {string} Chat data
 */
function importKoboldLiteChat(_userName, _characterName, data) {
    const inputToken = '{{[INPUT]}}';
    const outputToken = '{{[OUTPUT]}}';

    /** @type {function(string): object} */
    function processKoboldMessage(msg) {
        const isUser = msg.includes(inputToken);
        return {
            name: isUser ? userName : characterName,
            is_user: isUser,
            mes: msg.replaceAll(inputToken, '').replaceAll(outputToken, '').trim(),
            send_date: new Date().toISOString(),
            extra: {},
        };
    }

    // Create the header
    const userName = String(data.savedsettings.chatname);
    const characterName = String(data.savedsettings.chatopponent).split('||$||')[0];
    const header = {
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    };
    // Format messages
    const formattedMessages = data.actions.map(processKoboldMessage);
    // Add prompt if available
    if (data.prompt) {
        formattedMessages.unshift(processKoboldMessage(data.prompt));
    }
    // Combine header and messages
    const chatData = [header, ...formattedMessages];
    return chatData.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Flattens `msg` and `swipes` data from Chub Chat format.
 * Only changes enough to make it compatible with the standard chat serialization format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {string[]} lines serialised JSONL data
 * @returns {string} Converted data
 */
function flattenChubChat(userName, characterName, lines) {
    function flattenSwipe(swipe) {
        return swipe.message ? swipe.message : swipe;
    }

    function convert(line) {
        const lineData = tryParse(line);
        if (!lineData) return line;

        if (lineData.mes && lineData.mes.message) {
            lineData.mes = lineData?.mes.message;
        }

        if (lineData?.swipes && Array.isArray(lineData.swipes)) {
            lineData.swipes = lineData.swipes.map(swipe => flattenSwipe(swipe));
        }

        return JSON.stringify(lineData);
    }

    return (lines ?? []).map(convert).join('\n');
}

/**
 * Imports a chat from RisuAI format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Imported chat data
 * @returns {string} Chat data
 */
function importRisuChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.data.message) {
        const isUser = message.role === 'user';
        chat.push({
            name: message.name ?? (isUser ? userName : characterName),
            is_user: isUser,
            send_date: new Date(Number(message.time ?? Date.now())).toISOString(),
            mes: message.data ?? '',
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Checks if the chat being saved has the same integrity as the one being loaded.
 * @param {string} filePath Path to the chat file
 * @param {string} integritySlug Integrity slug
 * @returns {Promise<boolean>} Whether the chat is intact
 */
async function checkChatIntegrity(filePath, integritySlug) {
    // If the chat file doesn't exist, assume it's intact
    if (!fs.existsSync(filePath)) {
        return true;
    }

    // If the chat file is empty, there is nothing that could be lost by overwriting it
    if (fs.statSync(filePath).size === 0) {
        return true;
    }

    // Parse the first line of the chat file as JSON. Strip a UTF-8 BOM an external editor may have added.
    const firstLine = await readFirstLine(filePath);
    const jsonData = tryParse(String(firstLine ?? '').replace(/^\uFEFF/, ''));

    // If the first line of a non-empty file is not a JSON object, the file may be corrupted or truncated.
    // Fail the check so the client asks for an explicit overwrite confirmation instead of silently losing data.
    if (typeof jsonData !== 'object' || jsonData === null || Array.isArray(jsonData)) {
        console.warn(`File "${filePath}" is not empty, but its first line could not be parsed as a chat header. Overwriting it requires an explicit confirmation.`);
        return false;
    }

    const chatIntegrity = jsonData?.chat_metadata?.integrity;

    // If the chat has no integrity metadata, assume it's intact (legacy chats created before integrity checks existed)
    if (!chatIntegrity) {
        console.debug(`File "${filePath}" does not have integrity metadata matching "${integritySlug}". The integrity validation has been skipped.`);
        return true;
    }

    // Check if the integrity matches
    return chatIntegrity === integritySlug;
}

/**
 * @typedef {Object} ChatInfo
 * @property {string} [file_id] - The name of the chat file (without extension)
 * @property {string} [file_name] - The name of the chat file (with extension)
 * @property {string} [file_size] - The size of the chat file in a human-readable format
 * @property {number} [chat_items] - The number of chat items in the file
 * @property {string} [mes] - The last message in the chat
 * @property {number|string} [last_mes] - The timestamp of the last message
 * @property {object} [chat_metadata] - Additional chat metadata
 * @property {boolean} [match] - Whether the chat matches the search criteria
 */

/**
 * Reads the information from a chat file.
 * @param {string} pathToFile - Path to the chat file
 * @param {object} additionalData - Additional data to include in the result
 * @param {boolean} withMetadata - Whether to read chat metadata
 * @param {ChatMatchFunction|null} matcher - Optional function to match messages
 * @returns {Promise<ChatInfo>}
 *
 * @typedef {(textArray: string[]) => boolean} ChatMatchFunction
 */
export async function getChatInfo(pathToFile, additionalData = {}, withMetadata = false, matcher = null) {
    const parsedPath = path.parse(pathToFile);
    const hasMatcher = (typeof matcher === 'function');

    // A chat that is deleted while a scan is running is not an error: treat it like a corrupted chat and move on.
    const chatVanished = () => {
        console.warn('Chat file was deleted while it was being scanned:', pathToFile);
        return { match: false };
    };

    let stats;
    try {
        stats = await fs.promises.stat(pathToFile);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return chatVanished();
        }
        throw error;
    }

    const chatData = {
        match: false,
        file_id: parsedPath.name,
        file_name: parsedPath.base,
        file_size: formatBytes(stats.size),
        chat_items: 0,
        mes: '[The chat is empty]',
        last_mes: stats.mtimeMs,
        ...additionalData,
    };

    if (stats.size === 0) {
        return chatData;
    }

    return new Promise((res, rej) => {
        const fileStream = fs.createReadStream(pathToFile);

        // The file can still disappear between the stat above and the stream opening
        fileStream.on('error', (error) => {
            if (error.code === 'ENOENT') {
                res(chatVanished());
                return;
            }
            rej(error);
        });

        const rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity,
        });

        // readline re-emits input stream errors; without a listener the emit throws
        rl.on('error', (error) => {
            if (error.code === 'ENOENT') {
                res(chatVanished());
                return;
            }
            rej(error);
        });

        let lastLine;
        let itemCounter = 0;
        let hasAnyMatch = false;
        let matchBuffer = [];
        rl.on('line', (line) => {
            if (withMetadata && itemCounter === 0) {
                const jsonData = tryParse(line);
                if (jsonData && _.isObjectLike(jsonData.chat_metadata)) {
                    chatData.chat_metadata = jsonData.chat_metadata;
                }
            }
            // Skip matching if any match was already found
            if (hasMatcher && !hasAnyMatch && itemCounter > 0) {
                const jsonData = tryParse(line);
                if (jsonData) {
                    matchBuffer.push(jsonData.mes || '');
                    if (matcher(matchBuffer)) {
                        hasAnyMatch = true;
                        matchBuffer = [];
                    }
                }
            }
            itemCounter++;
            lastLine = line;
        });
        rl.on('close', () => {
            if (lastLine) {
                const jsonData = tryParse(lastLine);
                if (jsonData && (jsonData.name || jsonData.character_name || jsonData.chat_metadata)) {
                    chatData.chat_items = (itemCounter - 1);
                    chatData.mes = jsonData.mes || '[The message is empty]';
                    chatData.last_mes = jsonData.send_date || new Date(Math.round(stats.mtimeMs)).toISOString();
                    chatData.match = hasMatcher ? hasAnyMatch : true;

                    res(chatData);
                } else {
                    console.warn('Found an invalid or corrupted chat file:', pathToFile);
                    res({});
                }
            } else {
                // The file was truncated after the stat reported a non-zero size
                res({});
            }
        });
    });
}

export const router = express.Router();

router.get('/status', (request, response) => {
    try { return response.json(getChatStateStatus(request.user.directories)); }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/list', (request, response) => {
    try {
        const owner = ownerFromBody(request.body);
        return response.json({ chats: sqliteChats(request).listChats({
            kind: request.body?.allOwners ? undefined : owner.kind,
            ownerKey: request.body?.allOwners ? undefined : owner.ownerKey,
            includeDeleted: request.body?.includeDeleted === true,
        }) });
    } catch (error) { return sendChatStateError(response, error); }
});

router.post('/create', (request, response) => {
    try {
        const owner = ownerFromBody(request.body);
        return response.json(sqliteChats(request).createChat({
            chatId: request.body?.chatId,
            ...owner,
            name: request.body?.name,
            metadata: request.body?.metadata,
            messages: request.body?.messages,
            mutationId: request.body?.mutationId,
            parentChatId: request.body?.parentChatId,
            branchMessageId: request.body?.branchMessageId,
        }));
    } catch (error) { return sendChatStateError(response, error); }
});

router.post('/commit', (request, response) => {
    try {
        const result = sqliteChats(request).commitChat(request.body || {});
        if (result.loreChanged) getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .reconcileProjections();
        return response.json(result);
    }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/select', (request, response) => {
    try { return response.json(sqliteChats(request).selectChat(request.body || {})); }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/mutation/status', (request, response) => {
    try { return response.json(sqliteChats(request).mutationStatus(request.body?.mutationId)); }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/variants/select', (request, response) => {
    try {
        const result = sqliteChats(request).selectMessageVariant(request.body || {});
        if (result.loreChanged) getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .reconcileProjections();
        return response.json(result);
    }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/variants/delete', (request, response) => {
    try {
        const result = sqliteChats(request).deleteMessageVariant(request.body || {});
        if (result.loreChanged) getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .reconcileProjections();
        return response.json(result);
    }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/variants/list', (request, response) => {
    try { return response.json(sqliteChats(request).listMessageVariants(request.body || {})); }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/branch', (request, response) => {
    try {
        const result = sqliteChats(request).branchChat(request.body || {});
        const lorebooks = getLorebookRepository(request.user.directories.root, request.user.directories.worlds);
        lorebooks.reconcileProjections();
        return response.json({ ...result, projection: {
            chat: result.projection || { pending: false }, lorebooks: lorebooks.getStatus(),
        } });
    }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/restore', (request, response) => {
    try { return response.json(sqliteChats(request).restoreChat(request.body || {})); }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/purge', (request, response) => {
    try {
        const result = sqliteChats(request).purgeChat(request.body || {});
        getLorebookRepository(request.user.directories.root, request.user.directories.worlds).reconcileProjections();
        return response.json(result);
    }
    catch (error) { return sendChatStateError(response, error); }
});

router.post('/messages/search', (request, response) => {
    try { return response.json({ results: sqliteChats(request).search(request.body?.query, request.body || {}) }); }
    catch (error) { return sendChatStateError(response, error); }
});

// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error
class IntegrityMismatchError extends Error {
    constructor(...params) {
        // Pass remaining arguments (including vendor specific ones) to parent constructor
        super(...params);
        // Maintains proper stack trace for where our error was thrown (non-standard)
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, IntegrityMismatchError);
        }
        this.date = new Date();
    }
}

/**
 * Tries to save the chat data to a file, performing an integrity check if required.
 * @param {Array} chatData The chat array to save.
 * @param {string} filePath Target file path for the data.
 * @param {boolean} skipIntegrityCheck If undefined, the chat's integrity will not be checked.
 * @param {string} handle The users handle, passed to getBackupFunction.
 * @param {string} cardName Passed to backupChat.
 * @param {string} backupDirectory Passed to backupChat.
 */
export async function trySaveChat(chatData, filePath, skipIntegrityCheck = false, handle, cardName, backupDirectory) {
    const jsonlData = chatData?.map(m => JSON.stringify(m)).join('\n');

    const doIntegrityCheck = (checkIntegrity && !skipIntegrityCheck);
    const chatIntegritySlug = doIntegrityCheck ? chatData?.[0]?.chat_metadata?.integrity : undefined;

    if (chatIntegritySlug && !await checkChatIntegrity(filePath, chatIntegritySlug)) {
        throw new IntegrityMismatchError(`Chat integrity check failed for "${filePath}". The expected integrity slug was "${chatIntegritySlug}".`);
    }
    tryWriteFileSync(filePath, jsonlData);
    getBackupFunction(handle, cardName)(backupDirectory, cardName, jsonlData);
}

router.post('/save', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body?.chatId || !request.body?.mutationId
            || !Number.isInteger(request.body?.expectedRevision) || !request.body?.loadToken) {
            return response.status(428).json({
                error: 'Revisioned SQLite chat save contract is required.',
                code: 'REVISION_CONTRACT_REQUIRED',
            });
        }
        const chatData = request.body.chat;
        if (!Array.isArray(chatData)) return response.status(400).json({ error: 'chat must be an array.' });
        const header = chatData[0]?.chat_metadata ? chatData[0] : null;
        const messages = header ? chatData.slice(1) : chatData;
        const result = sqliteChats(request).commitChat({
            chatId: request.body.chatId,
            expectedRevision: request.body.expectedRevision,
            mutationId: request.body.mutationId,
            loadToken: request.body.loadToken,
            operations: [{
                type: 'snapshot.replace',
                metadata: header?.chat_metadata ?? request.body.metadata,
                messages,
                allowClear: request.body.clearConfirmation === 'CLEAR_CHAT',
            }],
        });
        if (result.loreChanged) getLorebookRepository(request.user.directories.root, request.user.directories.worlds)
            .reconcileProjections();
        return response.json({ ok: true, ...result });
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

/**
 * Gets the chat as an object.
 * @param {string} chatFilePath The full chat file path.
 * @returns {Array}} If the chatFilePath cannot be read, this will return [].
 */
export function getChatData(chatFilePath) {
    let chatData = [];

    const chatJSON = tryReadFileSync(chatFilePath) ?? '';
    if (chatJSON.length > 0) {
        const lines = chatJSON.split('\n');
        // Iterate through the array of strings and parse each line as JSON
        chatData = lines.map(line => tryParse(line)).filter(x => x);
    } else {
        console.warn(`File not found: ${chatFilePath}. The chat does not exist or is empty.`);
    }

    return chatData;
}

router.post('/get', validateAvatarUrlMiddleware, function (request, response) {
    try {
        const repository = sqliteChats(request);
        const chat = request.body?.chatId
            ? repository.getChat(request.body.chatId)
            : repository.findChat('character', String(request.body.avatar_url || '').replace(/\.png$/i, ''), request.body.file_name);
        if (!chat) return response.status(404).json({ error: 'Chat not found.', code: 'CHAT_NOT_FOUND' });
        const publicChat = { ...chat };
        delete publicChat.drafts;
        if (request.body?.format === 'envelope') return response.json(publicChat);
        response.setHeader('X-Chat-ID', chat.chatId);
        response.setHeader('X-Chat-Revision', String(chat.revision));
        response.setHeader('X-Chat-Load-Token', chat.loadToken);
        return response.json([{
            chat_metadata: { ...chat.metadata, storage: { chatId: chat.chatId, revision: chat.revision,
                name: chat.name } },
            user_name: 'unused',
            character_name: 'unused',
        }, ...chat.messages]);
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

router.post('/rename', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body?.chatId || !request.body?.mutationId
            || !Number.isInteger(request.body?.expectedRevision) || !request.body?.loadToken) {
            return response.status(428).json({ error: 'Revisioned chat rename contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        const name = String(request.body.name || request.body.renamed_file || '').replace(/\.jsonl$/i, '');
        const result = sqliteChats(request).renameChat({ ...request.body, name });
        return response.json({ ok: true, sanitizedFileName: result.name, ...result });
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

router.post('/delete', validateAvatarUrlMiddleware, function (request, response) {
    try {
        if (!request.body?.chatId || !request.body?.mutationId
            || !Number.isInteger(request.body?.expectedRevision) || !request.body?.loadToken) {
            return response.status(428).json({ error: 'Revisioned chat delete contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        return response.json({ ok: true, ...sqliteChats(request).deleteChat(request.body) });
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

router.post('/export', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const repository = sqliteChats(request);
        const requestedName = String(request.body?.file || '').replace(/\.jsonl$/i, '');
        const owner = ownerFromBody(request.body);
        const chat = request.body?.chatId
            ? repository.getChat(request.body.chatId)
            : repository.findChat(owner.kind, owner.ownerKey, requestedName)
                || (owner.kind === 'group' ? repository.findAnyChatByName('group', requestedName) : null);
        if (!chat) return response.status(404).json({ message: 'Could not find the requested chat.' });
        const exportfilename = request.body.exportfilename || `${sanitize(chat.name)}.${request.body.format || 'jsonl'}`;
        if (request.body.format === 'jsonl') {
            const header = { chat_metadata: { ...chat.metadata, storage: {
                chatId: chat.chatId, revision: chat.revision, name: chat.name,
            } }, user_name: 'unused', character_name: 'unused' };
            const result = [header, ...chat.messages].map(item => JSON.stringify(item)).join('\n');
            return response.status(200).json({ message: `Chat saved to ${exportfilename}`, result });
        }
        const result = chat.messages.filter(item => !item.is_system && item.mes)
            .map(item => `${item.name}: ${(item?.extra?.display_text || item.mes || '').replace(/\r?\n/g, '\n')}\n`)
            .join('\n');
        return response.status(200).json({ message: `Chat saved to ${exportfilename}`, result });
    } catch (err) {
        return sendChatStateError(response, err);
    }
});

router.post('/group/import', function (request, response) {
    try {
        const filedata = request.file;
        const groupId = String(request.body?.groupId || request.body?.group_id || '');
        if (!filedata || !groupId) return response.status(400).json({ error: 'A file and groupId are required.' });
        const pathToUpload = path.join(filedata.destination, filedata.filename);
        const parsed = parseImportedJsonl(fs.readFileSync(pathToUpload, 'utf8'));
        const importedMessages = parsed.messages.map(message => ({ ...message, message_id: undefined }));
        const chatname = uniqueImportedName(sqliteChats(request), 'group', groupId, humanizedDateTime());
        const created = sqliteChats(request).createChat({ kind: 'group', ownerKey: groupId, name: chatname,
            metadata: parsed.metadata, messages: importedMessages, mutationId: crypto.randomUUID() });
        fs.unlinkSync(pathToUpload);
        return response.send({ res: created.chatId, chatId: created.chatId, name: created.name });
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

function parseImportedJsonl(data) {
    const values = String(data || '').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    if (!values.length) throw new ChatStateError('The imported chat is empty.', 'INVALID_CHAT_IMPORT', 400);
    const header = values[0]?.chat_metadata ? values.shift() : null;
    if (!header && !values[0]?.name && !values[0]?.character_name) {
        throw new ChatStateError('The imported JSONL is not a recognized chat.', 'INVALID_CHAT_IMPORT', 400);
    }
    return { metadata: header?.chat_metadata || {}, messages: values };
}

function getDatabaseChatInfo(repository, summary, extra = {}, withMetadata = false) {
    const chat = repository.getChat(summary.chatId);
    const last = chat.messages.at(-1) || {};
    const bytes = Buffer.byteLength(JSON.stringify(chat.messages));
    return {
        ...extra,
        chat_id: chat.chatId,
        file_id: chat.chatId,
        file_name: chat.name,
        file_size: formatBytes(bytes),
        chat_items: chat.messages.length,
        message_count: chat.messages.length,
        mes: last.mes || '[The message is empty]',
        preview_message: getPreviewMessage(last.mes),
        last_mes: last.send_date || new Date(summary.updatedAt).toISOString(),
        revision: chat.revision,
        load_token: chat.loadToken,
        metadata: withMetadata ? chat.metadata : undefined,
    };
}

function uniqueImportedName(repository, kind, ownerKey, preferred) {
    const base = String(preferred || humanizedDateTime()).replace(/\.jsonl$/i, '');
    let name = base;
    let suffix = 2;
    while (repository.findChat(kind, ownerKey, name)) name = `${base} (${suffix++})`;
    return name;
}

router.post('/import', validateAvatarUrlMiddleware, function (request, response) {
    if (!request.body) return response.sendStatus(400);

    const format = request.body.file_type;
    const avatarUrl = (request.body.avatar_url).replace('.png', '');
    const characterName = sanitize(request.body.character_name) || 'Character';
    const userName = sanitize(request.body.user_name) || 'User';
    const fileNames = [];

    if (!request.file) {
        return response.sendStatus(400);
    }

    try {
        const pathToUpload = path.join(request.file.destination, request.file.filename);
        const data = fs.readFileSync(pathToUpload, 'utf8');
        const repository = sqliteChats(request);

        const handleChat = (serialized) => {
            const parsed = parseImportedJsonl(serialized);
            const importedMessages = parsed.messages.map(message => ({ ...message, message_id: undefined }));
            const preferred = `${characterName} - ${humanizedDateTime()} imported`;
            const name = uniqueImportedName(repository, 'character', avatarUrl, preferred);
            const created = repository.createChat({ kind: 'character', ownerKey: avatarUrl, name,
                metadata: parsed.metadata, messages: importedMessages, mutationId: crypto.randomUUID() });
            fileNames.push(created.name);
        };

        if (format === 'json') {
            fs.unlinkSync(pathToUpload);
            const jsonData = JSON.parse(data);

            /** @type {function(string, string, object): string|string[]} */
            let importFunc;

            if (jsonData.savedsettings !== undefined) { // Kobold Lite format
                importFunc = importKoboldLiteChat;
            } else if (jsonData.histories !== undefined) { // CAI Tools format
                importFunc = importCAIChat;
            } else if (Array.isArray(jsonData.data_visible)) { // oobabooga's format
                importFunc = importOobaChat;
            } else if (Array.isArray(jsonData.messages)) { // Agnai's format
                importFunc = importAgnaiChat;
            } else if (jsonData.type === 'risuChat') { // RisuAI format
                importFunc = importRisuChat;
            } else { // Unknown format
                console.error('Incorrect chat format .json');
                return response.send({ error: true });
            }

            const chat = importFunc(userName, characterName, jsonData);

            if (Array.isArray(chat)) {
                chat.forEach(handleChat);
            } else {
                handleChat(chat);
            }

            return response.send({ res: true, fileNames });
        }

        if (format === 'jsonl') {
            let lines = data.split('\n');
            const header = lines[0];

            const jsonData = JSON.parse(header);

            if (!(jsonData.user_name !== undefined || jsonData.name !== undefined || jsonData.chat_metadata !== undefined)) {
                console.error('Incorrect chat format .jsonl');
                return response.send({ error: true });
            }

            // Do a tiny bit of work to import Chub Chat data
            // Processing the entire file is so fast that it's not worth checking if it's a Chub chat first
            let flattenedChat = data;
            try {
                // flattening is unlikely to break, but it's not worth failing to
                // import normal chats in an attempt to import a Chub chat
                flattenedChat = flattenChubChat(userName, characterName, lines);
            } catch (error) {
                console.warn('Failed to flatten Chub Chat data: ', error);
            }

            handleChat(flattenedChat);
            fs.unlinkSync(pathToUpload);
            response.send({ res: true, fileNames });
        }
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    }
});

router.post('/group/get', (request, response) => {
    try {
        if (!request.body?.id && !request.body?.chatId) return response.sendStatus(400);
        const repository = sqliteChats(request);
        const chat = request.body.chatId || UUID_PATTERN.test(String(request.body.id || ''))
            ? repository.getChat(request.body.chatId || request.body.id)
            : repository.findChat('group', String(request.body.groupId || ''), request.body.id)
                || repository.findAnyChatByName('group', request.body.id);
        if (!chat) return response.status(404).json({ error: 'Chat not found.', code: 'CHAT_NOT_FOUND' });
        const publicChat = { ...chat };
        delete publicChat.drafts;
        if (request.body?.format === 'envelope') return response.json(publicChat);
        response.setHeader('X-Chat-ID', chat.chatId);
        response.setHeader('X-Chat-Revision', String(chat.revision));
        response.setHeader('X-Chat-Load-Token', chat.loadToken);
        return response.json([{
            chat_metadata: { ...chat.metadata, storage: { chatId: chat.chatId, revision: chat.revision,
                name: chat.name } },
            user_name: 'unused', character_name: 'unused',
        }, ...chat.messages]);
    } catch (error) { return sendChatStateError(response, error); }
});

router.post('/group/info', async (request, response) => {
    try {
        if (!request.body?.id && !request.body?.chatId) return response.sendStatus(400);
        const repository = sqliteChats(request);
        const chat = repository.getChat(request.body.chatId || request.body.id);
        const summary = repository.listChats({ kind: 'group', ownerKey: chat.owner.key })
            .find(item => item.chatId === chat.chatId);
        return response.send(getDatabaseChatInfo(repository, summary, { group: chat.owner.key }, true));
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

router.post('/group/delete', (request, response) => {
    try {
        if (!request.body?.chatId || !request.body?.mutationId
            || !Number.isInteger(request.body?.expectedRevision) || !request.body?.loadToken) {
            return response.status(428).json({ error: 'Revisioned group chat delete contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        return response.json({ ok: true, ...sqliteChats(request).deleteChat(request.body) });
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

router.post('/group/save', async function (request, response) {
    try {
        const chatData = request.body.chat;
        if (!request.body?.chatId || !request.body?.mutationId
            || !Number.isInteger(request.body?.expectedRevision) || !request.body?.loadToken) {
            return response.status(428).json({ error: 'Revisioned SQLite chat save contract is required.', code: 'REVISION_CONTRACT_REQUIRED' });
        }
        if (!Array.isArray(chatData)) return response.status(400).json({ error: 'chat must be an array.' });
        const header = chatData[0]?.chat_metadata ? chatData[0] : null;
        const result = sqliteChats(request).commitChat({
            chatId: request.body.chatId,
            expectedRevision: request.body.expectedRevision,
            mutationId: request.body.mutationId,
            loadToken: request.body.loadToken,
            operations: [{ type: 'snapshot.replace', metadata: header?.chat_metadata,
                messages: header ? chatData.slice(1) : chatData,
                allowClear: request.body.clearConfirmation === 'CLEAR_CHAT' }],
        });
        return response.json({ ok: true, ...result });
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

router.post('/search', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const { query, avatar_url, group_id } = request.body;
        const repository = sqliteChats(request);
        const owner = group_id
            ? { kind: 'group', ownerKey: String(group_id) }
            : { kind: 'character', ownerKey: String(avatar_url || '').replace(/\.png$/i, '') };
        const fragments = String(query || '').trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
        const chats = repository.listChats(owner);
        const results = [];
        for (const summary of chats) {
            const full = repository.getChat(summary.chatId);
            const last = full.messages.at(-1) || {};
            const searchable = [full.name, ...full.messages.map(message => `${message.name || ''}\n${message.mes || ''}`)]
                .join('\n').toLocaleLowerCase();
            if (fragments.some(fragment => !searchable.includes(fragment))) continue;
            const bytes = Buffer.byteLength(JSON.stringify(full.messages));
            results.push({
                chat_id: full.chatId,
                file_name: full.name,
                file_size: formatBytes(bytes),
                message_count: full.messages.length,
                last_mes: last.send_date || new Date(summary.updatedAt).toISOString(),
                preview_message: getPreviewMessage(last.mes),
                revision: full.revision,
                load_token: full.loadToken,
            });
        }
        return response.json(results);
    } catch (error) {
        return sendChatStateError(response, error);
    }
});

router.post('/recent', async function (request, response) {
    try {
        const repository = sqliteChats(request);
        const pinnedChats = Array.isArray(request.body.pinned) ? request.body.pinned : [];
        const allChats = repository.listChats();
        const max = parseInt(request.body.max ?? Number.MAX_SAFE_INTEGER) + pinnedChats.length;
        const isPinned = chat => pinnedChats.some(p => p.chatId === chat.chatId
            || (String(p.file_name || '').replace(/\.jsonl$/i, '') === chat.name
                && (p.avatar === `${chat.owner.key}.png` || String(p.group) === chat.owner.key)));
        const recentChats = allChats.sort((a, b) => {
            const isAPinned = isPinned(a);
            const isBPinned = isPinned(b);
            if (isAPinned && !isBPinned) return -1;
            if (!isAPinned && isBPinned) return 1;
            return b.updatedAt - a.updatedAt;
        }).slice(0, max);
        return response.send(recentChats.map(chat => getDatabaseChatInfo(repository, chat,
            chat.kind === 'group' ? { group: chat.owner.key } : { avatar: `${chat.owner.key}.png` },
            !!request.body.metadata)));
    } catch (error) {
        return sendChatStateError(response, error);
    }
});
