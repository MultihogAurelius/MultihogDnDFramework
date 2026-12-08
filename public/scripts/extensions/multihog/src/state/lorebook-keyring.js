import { isSkeletonEntry } from './lore-entry-role.js';
import { getEntryReference } from './lorebook-identifiers.js';

/**
 * True when the query is a dumped list of names rather than one keyword/phrase.
 * Existence checks belong on ARCHIVE INDEX, not grep_lore.
 */
export function isConcatenatedNameDump(query) {
    const raw = String(query || '').trim();
    if (!raw) return false;
    const commaParts = raw.split(/\s*,\s*/).filter(Boolean);
    if (commaParts.length >= 3) return true;
    const words = raw.split(/\s+/).filter(Boolean);
    if (words.length < 8) return false;
    const titled = words.filter(word => /^[A-Z]/.test(word));
    const lowercase = words.filter(word => /^[a-z]/.test(word));
    return titled.length >= 5 && lowercase.length <= 2;
}

const EXISTENCE_GREP_HINT = 'Do not search to check whether entries exist. ACTIVE MEMORY, NEWLY ACTIVATED THIS TURN, and ARCHIVE INDEX are the complete catalog (ARCHIVE INDEX includes compact ID, label, and keywords). If a name is not listed, it does not exist — record it. grep_lore takes one keyword or phrase, not a list of names.';

/**
 * Builds the summary "Keyring" text for archive (inactive) entries only.
 * Active entries are excluded to avoid double-listing them in the agent context.
 * Accepts either normalized catalog rows or compatibility world-info books.
 * @param {object|Array<{id:string,category:string,label:string,keys:string[]} >} source
 * @param {string[]} activeKeys - Immutable compact IDs currently active.
 */
export function buildKeyringText(source, activeKeys = []) {
    const activeSet = new Set(activeKeys);
    const groups = new Map();
    const add = (category, id, label, keys) => {
        if (!id || activeSet.has(id)) return;
        const group = String(category || id.split(':')[0] || 'WI').toUpperCase();
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(`${id} | ${label || 'Unnamed'} | ${(keys || []).join('; ')}`.trimEnd());
    };
    if (Array.isArray(source)) {
        for (const row of source) {
            if (!isSkeletonEntry(row)) add(row.category, row.id, row.path || row.label, row.keys);
        }
    } else {
        for (const [bookName, bookData] of Object.entries(source || {})) {
            if (!bookData?.entries) continue;
            for (const [uid, entry] of Object.entries(bookData.entries)) {
                if (isSkeletonEntry(entry)) continue;
                const id = getEntryReference(bookName, uid, entry);
                add(id.split(':')[0], id, entry.comment || entry.key?.[0], entry.key || []);
            }
        }
    }
    return [...groups.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([category, lines]) => `[${category}]\n${lines.join('\n')}`)
        .join('\n\n');
}

/**
 * Search labels and bodies. Never used to prove that a name is absent — the keyring already lists every entry.
 * @param {object} allBooks
 * @param {string} query
 * @returns {string[]}
 */
export function grepLoreInBooks(allBooks, query) {
    if (isConcatenatedNameDump(query)) return [EXISTENCE_GREP_HINT];
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    const hits = [];
    for (const [name, book] of Object.entries(allBooks || {})) {
        for (const [uid, entry] of Object.entries(book.entries || {})) {
            if (isSkeletonEntry(entry)) continue;
            const keys = Array.isArray(entry.key) ? entry.key.join(' ') : '';
            const haystack = `${entry.content || ''} ${entry.comment || ''} ${keys}`.toLowerCase();
            if (haystack.includes(q)) {
                hits.push(`[${getEntryReference(name, uid, entry)}] "${entry.comment || uid}": ${(entry.content || '').substring(0, 120)}...`);
            }
        }
    }
    return hits;
}
