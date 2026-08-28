import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { DOCUMENT_TYPES } from './document-types.js';

export const PORTRAIT_STORAGE_FOLDERS = ['multihogframework_portraits', 'rpg_tracker_portraits'];
const SKIP_CHAT_SEGMENTS = new Set(['_npc_library']);
const IMAGE_MAP_KEYS = ['customPortraits', 'customLocationImages'];

export function sanitizePortraitStorageSegment(value, fallback = 'unknown') {
    const cleaned = String(value || '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 80);
    return cleaned || fallback;
}

export function parseManagedPortraitFilename(filename) {
    if (typeof filename !== 'string' || !filename) return null;
    const base = filename.replace(/\.[^.]+$/, '');
    const parts = base.split('__');
    if (parts.length < 2) return null;
    const chatSegment = parts[0];
    let entityParts = parts.slice(1);
    let timestamp = 0;
    if (/^\d{10,}$/.test(entityParts[entityParts.length - 1] || '')) {
        timestamp = Number(entityParts.pop());
    }
    if (!entityParts.length) return null;
    const entitySegment = entityParts.join('__');
    const isLocation = entitySegment.startsWith('loc__');
    const rawKey = isLocation ? entitySegment.slice('loc__'.length) : entitySegment;
    const key = isLocation
        ? rawKey.replace(/_{2,}/g, ' :: ').replace(/_/g, ' ')
        : rawKey.replace(/_/g, ' ');
    return { chatSegment, entitySegment, isLocation, key, timestamp };
}

export function resolvePortraitChatId(chatSegment, chatIds) {
    if (!chatSegment || SKIP_CHAT_SEGMENTS.has(chatSegment)) return null;
    const ids = [...chatIds];
    const exact = ids.find(id => id === chatSegment);
    if (exact) return exact;
    return ids.find(id => sanitizePortraitStorageSegment(id, '') === chatSegment) || null;
}

function ensureMap(target, key) {
    if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {};
    return target[key];
}

function fillMapKey(map, key, storedPath) {
    if (!key || map[key]) return false;
    map[key] = storedPath;
    return true;
}

function isEmptyImageMap(value) {
    return !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length === 0;
}

const ALLOW_EMPTY_IMAGE_MAP_REASONS = new Set(['purge-portraits', 'factory-reset']);

/**
 * Empty portrait/location maps must not replace stored links unless the client
 * explicitly allows it (user purge / factory reset / last-item delete).
 */
export function preserveCampaignImageMaps(incoming, existing, { allowEmpty = false, checkpointReason = '' } = {}) {
    if (allowEmpty || ALLOW_EMPTY_IMAGE_MAP_REASONS.has(String(checkpointReason || '')) || !incoming) {
        return incoming;
    }
    const next = { ...incoming };
    const stored = existing && typeof existing === 'object' ? existing : {};
    for (const key of IMAGE_MAP_KEYS) {
        if (isEmptyImageMap(next[key]) && !isEmptyImageMap(stored[key])) {
            next[key] = stored[key];
        }
    }
    return next;
}

/**
 * Fill missing portrait/location map entries from surviving image files.
 * Existing links are never replaced.
 */
export function absorbPortraitFilesIntoCampaigns(campaigns, files, chatIds) {
    const next = { ...campaigns };
    for (const chatId of Object.keys(next)) {
        next[chatId] = { ...(next[chatId] || {}) };
        for (const mapKey of IMAGE_MAP_KEYS) {
            next[chatId][mapKey] = { ...(next[chatId][mapKey] || {}) };
        }
    }
    let added = 0;
    const sorted = [...files].sort((left, right) => (right.timestamp || 0) - (left.timestamp || 0));
    for (const file of sorted) {
        const parsed = file.parsed || parseManagedPortraitFilename(file.filename);
        if (!parsed) continue;
        const chatId = resolvePortraitChatId(parsed.chatSegment, chatIds);
        if (!chatId) continue;
        if (!next[chatId]) {
            next[chatId] = { customPortraits: {}, customLocationImages: {} };
        }
        const mapKey = parsed.isLocation ? 'customLocationImages' : 'customPortraits';
        const map = ensureMap(next[chatId], mapKey);
        if (fillMapKey(map, parsed.key, file.storedPath)) added++;
        if (parsed.isLocation) {
            const spaced = parsed.entitySegment.slice('loc__'.length).replace(/_/g, ' ');
            if (spaced !== parsed.key && fillMapKey(map, spaced, file.storedPath)) added++;
        }
    }
    return { campaigns: next, added };
}

function collectChatIdsFromDisk(userRoot, campaignKeys) {
    const ids = new Set(campaignKeys);
    const walk = directory => {
        if (!fs.existsSync(directory)) return;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const full = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                walk(full);
                continue;
            }
            if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                ids.add(path.basename(entry.name, '.jsonl'));
            }
        }
    };
    walk(path.join(userRoot, 'chats'));
    walk(path.join(userRoot, 'group chats'));
    return [...ids];
}

function listPortraitFiles(userRoot) {
    const files = [];
    for (const folder of PORTRAIT_STORAGE_FOLDERS) {
        const directory = path.join(userRoot, 'user', 'images', folder);
        if (!fs.existsSync(directory)) continue;
        for (const name of fs.readdirSync(directory)) {
            const full = path.join(directory, name);
            try {
                if (!fs.statSync(full).isFile()) continue;
            } catch {
                continue;
            }
            const parsed = parseManagedPortraitFilename(name);
            files.push({
                filename: name,
                storedPath: `user/images/${folder}/${name}`,
                timestamp: parsed?.timestamp || 0,
                parsed,
            });
        }
    }
    return files;
}

function campaignChanged(before, after) {
    return JSON.stringify(before?.customPortraits || {}) !== JSON.stringify(after.customPortraits || {})
        || JSON.stringify(before?.customLocationImages || {}) !== JSON.stringify(after.customLocationImages || {});
}

/**
 * Re-link surviving portrait files into SQLite campaign documents.
 * Fill-only: existing maps are left untouched.
 */
export function absorbPortraitFilesIntoRepository(repository, userRoot) {
    const files = listPortraitFiles(userRoot);
    if (!files.length) return { added: 0, campaigns: 0 };
    const documents = repository.listDocuments(DOCUMENT_TYPES.MULTIHOG_CAMPAIGN);
    const existing = Object.fromEntries(documents.map(document => [document.key, document.value]));
    const chatIds = collectChatIdsFromDisk(userRoot, Object.keys(existing));
    const { campaigns, added } = absorbPortraitFilesIntoCampaigns(existing, files, chatIds);
    if (!added) return { added: 0, campaigns: 0 };

    let written = 0;
    for (const [chatId, value] of Object.entries(campaigns)) {
        const previous = existing[chatId];
        if (!campaignChanged(previous, value)) continue;
        const document = documents.find(item => item.key === chatId);
        repository.commitDocument({
            type: DOCUMENT_TYPES.MULTIHOG_CAMPAIGN,
            key: chatId,
            value: previous ? { ...previous, customPortraits: value.customPortraits, customLocationImages: value.customLocationImages } : value,
            expectedRevision: document ? Number(document.revision) : 0,
            mutationId: `portrait-file-absorb:${chatId}:${crypto.randomUUID()}`,
            checkpointReason: 'migration',
        });
        written++;
    }
    if (written) {
        console.log(`[App State] Absorbed ${added} portrait file link(s) into ${written} campaign document(s).`);
    }
    return { added, campaigns: written };
}
