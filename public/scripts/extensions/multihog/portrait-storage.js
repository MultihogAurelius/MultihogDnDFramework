import { decodeHtml } from './memo-processor.js';
import { clearCampaignVisualReferences } from '../../multihog/visual-reference-clear.js';
import { findMemoActorId } from '../../multihog/memo-actor-identity.js';

/** Subfolder under `user/images/` for all Multihog portrait files. */
export const PORTRAIT_STORAGE_FOLDER = 'multihogframework_portraits';

/** Read-only recognition of old references; these files are never deleted by rendering or saves. */
const LEGACY_PORTRAIT_STORAGE_FOLDERS = ['rpg_tracker_portraits'];

function normalizeEntityName(name) {
    if (!name) return '';
    return decodeHtml(name).replace(/\s*\(.*?\)/g, '').trim();
}

export { normalizeEntityName };

/** Resolve a stored portrait ref for an entity label (handles HTML entities + class suffix). */
export function lookupCustomPortraitSrc(settings, entityName, portraitsMap, entryId = null, actorId = null, kind = null) {
    if (kind === 'player') {
        const records = Object.values(settings?.visualReferencesBySubjectId || {}).filter(record => record.available && record.category === 'PLAYER');
        return records.length === 1 ? resolvePortraitDisplaySrc(records[0].reference) : '';
    }
    // An explicit lore identity never falls back to a same-named entity's image.
    if (entryId !== null) {
        const record = settings?.visualReferencesByEntryId?.[entryId];
        return record?.available && record.category === 'NPC' ? resolvePortraitDisplaySrc(record.reference) : '';
    }
    const committedActorId = actorId ?? findMemoActorId(settings?.memoActorBindings, decodeHtml(entityName || ''));
    if (committedActorId !== null) {
        const record = settings?.visualReferencesByActorId?.[committedActorId];
        return record?.available && record.actorId === committedActorId ? resolvePortraitDisplaySrc(record.reference) : '';
    }
    const key = normalizeEntityName(entityName);
    if (!key) return '';
    const map = portraitsMap ?? settings?.customPortraits;
    // Lorebook Agent cards and tracker cards share this portrait map. Their names
    // are usually identical, but a case-insensitive fallback makes a tracker card
    // resilient to normal narrator formatting differences ("ALICE" vs "Alice").
    const raw = map?.[key] || Object.entries(map || {}).find(([storedName]) => {
        const stored = normalizeEntityName(storedName);
        return stored.localeCompare(key, undefined, { sensitivity: 'accent' }) === 0;
    })?.[1];
    return raw ? resolvePortraitDisplaySrc(raw) : '';
}

/** @returns {boolean} */
export function isPortraitDataUrl(src) {
    return typeof src === 'string' && src.startsWith('data:image/');
}

/** @returns {boolean} */
export function isManagedPortraitPath(src) {
    if (typeof src !== 'string') return false;
    const norm = src.replace(/^\//, '');
    const folders = [PORTRAIT_STORAGE_FOLDER, ...LEGACY_PORTRAIT_STORAGE_FOLDERS];
    return folders.some((folder) => norm.includes(`user/images/${folder}/`));
}

/** Normalize any stored portrait ref for use as an `<img src>`. */
export function resolvePortraitDisplaySrc(src) {
    return src || '';
}

export function sanitizeStorageSegment(value, fallback = 'unknown') {
    const cleaned = String(value || '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 80);
    return cleaned || fallback;
}


/** @param {object} settings */
export function collectAllPortraitRefs(settings) {
    const refs = new Set();
    const scan = (map) => {
        if (!map || typeof map !== 'object') return;
        for (const src of Object.values(map)) {
            if (typeof src === 'string' && src) refs.add(src);
        }
    };
    scan(settings.customPortraits);
    scan(settings.customLocationImages);
    return refs;
}

/** @param {object} settings */
export function countEmbeddedPortraitDataUrls(settings) {
    let count = 0;
    const scan = (map) => {
        if (!map || typeof map !== 'object') return;
        for (const src of Object.values(map)) {
            if (isPortraitDataUrl(src)) count++;
        }
    };
    scan(settings.customPortraits);
    scan(settings.customLocationImages);
    return count;
}

/**
 * Clear acknowledged campaign references, retaining bytes shared by other owners.
 */
export async function purgeAllPortraitData() {
    return clearCampaignVisualReferences();
}
