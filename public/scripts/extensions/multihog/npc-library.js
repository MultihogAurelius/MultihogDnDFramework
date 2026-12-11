/**
 * Global NPC Library — reusable NPC templates (CORE text + optional portrait)
 * that are not bound to a campaign chat. Export packages embed the portrait
 * as base64 so a single `.mnpc.json` file is enough to share an NPC.
 */

import { multihogFetch } from '../../multihog/api-fetch.js';
import { readStateComponent, commitNpcLibraryOperations } from './src/state/sqlite-state-store.js';
import { getCardAppearanceSynopsis } from './src/ui/panel/card-synopsis.js';
import {
    dataUrlFromPortraitPayload,
    findLibraryNpcById,
    findLibraryNpcByName,
    parseNpcPackages,
    serializeNpcPackage,
    slugifyNpcName,
} from './npc-library-lib.js';

export * from './npc-library-lib.js';

/** Detached presentation records; rendering cannot mutate the authoritative catalog. */
export function readNpcLibrary() {
    return structuredClone(readStateComponent('global-config', { fields: ['npcLibrary'] }).value.npcLibrary || []);
}

export function libraryNpcSynopsis(content) {
    return getCardAppearanceSynopsis(content) || '';
}

export function downloadTextFile(filename, text, mime = 'application/json') {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('Failed to read image'));
        reader.readAsDataURL(blob);
    });
}

/** Fetch a portrait URL/path (or pass through a data URL) as a data URL. */
export async function fetchSrcAsDataUrl(src) {
    if (!src) return '';
    if (String(src).startsWith('data:image/')) return src;
    const url = /^https?:\/\//i.test(src) || src.startsWith('/') ? src : `/${src}`;
    const res = await multihogFetch(url);
    if (!res.ok) throw new Error(`Failed to read portrait (${res.status})`);
    const blob = await res.blob();
    const dataUrl = await blobToDataUrl(blob);
    if (!String(dataUrl).startsWith('data:image/')) {
        throw new Error('Portrait was not an image');
    }
    return dataUrl;
}

/** Capture the authoritative catalog before any portrait read. */
export async function saveNpcToLibrary({ name, content, keys, portraitSrc, notes } = {}, { overwriteId } = {}) {
    const view = readStateComponent('global-config', { fields: ['npcLibrary'] });
    const catalog = { npcLibrary: view.value.npcLibrary || [] };
    const existing = overwriteId ? findLibraryNpcById(catalog, overwriteId) : findLibraryNpcByName(catalog, name);
    if (overwriteId && !existing) throw new Error('The inspected library record no longer exists.');
    const operation = { op: existing ? 'update' : 'create', ...(existing ? { id: existing.id } : {}),
        name, content: content || '', keys: keys || [], ...(notes === undefined ? {} : { notes }) };
    if (portraitSrc !== undefined) operation.portraitSrc = portraitSrc
        ? String(portraitSrc).startsWith('/api/multihog/images/media/') || String(portraitSrc).startsWith('data:image/')
            ? portraitSrc : await fetchSrcAsDataUrl(portraitSrc)
        : '';
    const result = await commitNpcLibraryOperations([operation], { expectedRevision: view.revision });
    return result.records[0];
}

export async function deleteNpcFromLibrary(id) {
    const view = readStateComponent('global-config', { fields: ['npcLibrary'] });
    if (!findLibraryNpcById(view.value, id)) return false;
    await commitNpcLibraryOperations([{ op: 'delete', id }], { expectedRevision: view.revision });
    return true;
}

export async function exportNpcToFile(record) {
    let portraitDataUrl = '';
    if (record?.portraitPath) {
        try {
            portraitDataUrl = await fetchSrcAsDataUrl(record.portraitPath);
        } catch (err) {
            console.warn('[RPG Tracker] NPC export could not read portrait:', err);
        }
    }
    const pkg = serializeNpcPackage(record, portraitDataUrl);
    downloadTextFile(
        `multihog_npc_${slugifyNpcName(record?.name)}.mnpc.json`,
        JSON.stringify(pkg, null, 2),
    );
    return !!pkg.portrait;
}

/**
 * Import one or more packages into the library. Name collisions get a suffix.
 * @returns {Promise<object[]>} Stored records.
 */
export async function importNpcPackages(text) {
    const view = readStateComponent('global-config', { fields: [] });
    const packages = parseNpcPackages(text);
    const operations = packages.map(pkg => ({ op: 'create', uniqueName: true,
        name: pkg.name, content: pkg.content, keys: pkg.keys || [], notes: pkg.notes || '',
        portraitSrc: dataUrlFromPortraitPayload(pkg.portrait) }));
    const result = await commitNpcLibraryOperations(operations, { expectedRevision: view.revision });
    return result.records;
}
