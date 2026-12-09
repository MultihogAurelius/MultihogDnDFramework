import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { actorName } from '../../public/scripts/multihog/memo-actor-identity.js';

export { actorName };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = () => { throw new MultihogStateError('Memo actor bindings failed verification.', 'MEMO_ACTOR_BINDINGS_INVALID', 503); };

export function visualMemoBlocks(memo) {
    return Object.fromEntries([...String(memo || '').matchAll(/\[([A-Z][A-Z0-9_ ]*)\]([\s\S]*?)\[\/\1\]/gi)]
        .map(match => [match[1].toUpperCase(), match[2].trim()]));
}

/** Prose names locate committed roster rows; they are never persisted entity identities. */
export function memoActors(tracker) {
    const blocks = visualMemoBlocks(tracker.currentMemo);
    const actors = [];
    for (const tag of ['CHARACTER', 'PARTY', 'BENCHED PARTY', 'COMBAT']) {
        const lines = String(blocks[tag] || '').split('\n');
        const first = lines.findIndex(value => value.trim());
        for (const [index, original] of lines.entries()) {
            const raw = original.trim().replace(/^[-*+•–—](?:\s+|(?=[A-Za-z]))/, '');
            const marker = raw.match(/^\(\((HP|HPB|HPBAR|BAR|B)\)\)\s*(.*)$/i);
            const line = marker ? marker[2].trim() : raw;
            const inlineBar = !marker ? line.match(/^(.+?)\s*\(\((?:BAR|B|HPBAR|HPB)[^)]*\)\)\s*(?:[+-]?[\d,]+|\?+)(?:\/(?:[\d,]+|\?+))?(?:\s*HP)?(?:\s*[:|,].*)?$/i) : null;
            const hp = inlineBar || (marker
                ? line.match(/^(.+?):\s*(?:[+-]?[\d,]+|\?+)(?:\/(?:[\d,]+|\?+))?(?:\s*HP)?(?:\s*[:|,].*)?$/i)
                : line.match(/^(.+?):\s*(?:[+-]?[\d,]+|\?+)(?:\/(?:[\d,]+|\?+))?\s*HP\b/i));
            const primary = tag === 'CHARACTER' && index === first ? line.match(/^(?:Name:\s*)?([^:\n]+)(?::.*)?$/i)?.[1] : null;
            const name = hp?.[1] || primary;
            if (name?.trim()) actors.push({ label: name.trim(), tag, content: blocks[tag] });
        }
    }
    return actors;
}

export function validateMemoActorBindings(bindings = {}) {
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings) || Object.keys(bindings).length > 512) fail();
    const labels = new Set();
    for (const [id, record] of Object.entries(bindings)) {
        if (!uuid.test(id) || !record || typeof record !== 'object' || Array.isArray(record)
            || Object.keys(record).some(key => key !== 'label') || typeof record.label !== 'string'
            || !actorName(record.label) || record.label.length > 500 || labels.has(actorName(record.label))) fail();
        labels.add(actorName(record.label));
    }
    return bindings;
}

/** Only the owning memo writer allocates IDs. Removed actors cannot lend their IDs to later namesakes. */
export function reconcileMemoActorBindings(prior, nextMemo) {
    const bindings = validateMemoActorBindings(prior.memoActorBindings || {});
    const priorNames = new Set(memoActors(prior).filter(actor => actor.tag !== 'CHARACTER').map(actor => actorName(actor.label)));
    const old = new Map(Object.entries(bindings).filter(([, actor]) => priorNames.has(actorName(actor.label)))
        .map(([id, actor]) => [actorName(actor.label), id]));
    const next = {};
    const used = new Set();
    for (const actor of memoActors({ currentMemo: nextMemo }).filter(actor => actor.tag !== 'CHARACTER')) {
        const name = actorName(actor.label);
        if (used.has(name)) continue; // The same roster actor may appear in PARTY and COMBAT.
        used.add(name);
        next[old.get(name) || crypto.randomUUID()] = { label: actor.label };
    }
    return validateMemoActorBindings(next);
}

export function memoHistoryValue(tracker) {
    const bindings = validateMemoActorBindings(tracker.memoActorBindings || {});
    const combatDefeatedUi = combatArchive(tracker.combatDefeatedUi === undefined ? [] : tracker.combatDefeatedUi);
    const quests = questArchive(tracker.quests === undefined ? [] : tracker.quests);
    return Object.keys(bindings).length || combatDefeatedUi.length || quests.length
        ? { version: 2, memo: tracker.currentMemo ?? '', memoActorBindings: bindings,
            ...(combatDefeatedUi.length ? { combatDefeatedUi } : {}), ...(quests.length ? { quests } : {}) } : tracker.currentMemo ?? '';
}

function questArchive(value) {
    if (!Array.isArray(value) || value.some(quest => !quest || typeof quest !== 'object' || Array.isArray(quest)
        || typeof quest.id !== 'string' || !quest.id)) {
        throw new MultihogStateError('Quest history failed verification.', 'QUEST_HISTORY_INVALID', 503);
    }
    return structuredClone(value);
}

function combatArchive(value) {
    if (!Array.isArray(value) || value.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry)
        || typeof entry.name !== 'string' || typeof entry.content !== 'string')) {
        throw new MultihogStateError('Combat display history failed verification.', 'COMBAT_HISTORY_INVALID', 503);
    }
    return structuredClone(value);
}

export function memoHistoryText(value) {
    if (typeof value === 'string') return value;
    if (!value || value.version !== 2 || typeof value.memo !== 'string') fail();
    validateMemoActorBindings(value.memoActorBindings);
    combatArchive(value.combatDefeatedUi === undefined ? [] : value.combatDefeatedUi);
    questArchive(value.quests === undefined ? [] : value.quests);
    return value.memo;
}

export function decodeMemoHistory(value) {
    if (typeof value === 'string') return { memo: value, memoActorBindings: reconcileMemoActorBindings({}, value), combatDefeatedUi: [], quests: [] };
    if (!value || value.version !== 2 || typeof value.memo !== 'string') fail();
    return { memo: value.memo, memoActorBindings: validateMemoActorBindings(value.memoActorBindings),
        combatDefeatedUi: combatArchive(value.combatDefeatedUi === undefined ? [] : value.combatDefeatedUi),
        quests: questArchive(value.quests === undefined ? [] : value.quests) };
}

/** An explicit UUID-bound rename, never an inference from a changed name or row position. */
export function prepareMemoActorRename(tracker, actorId, label) {
    const bindings = validateMemoActorBindings(tracker.memoActorBindings || {});
    if (!uuid.test(actorId || '') || typeof label !== 'string' || !label.trim() || label.length > 500
        || /[:\[\]\r\n\x00-\x1f]/.test(label)) {
        throw new MultihogStateError('A memo actor UUID and bounded single-line name are required.', 'INVALID_MEMO_ACTOR_RENAME', 400);
    }
    const actor = bindings[actorId];
    if (!actor || !memoActors(tracker).some(row => row.tag !== 'CHARACTER' && actorName(row.label) === actorName(actor.label))) {
        throw new MultihogStateError('This actor is no longer in the committed roster.', 'MEMO_ACTOR_UNAVAILABLE', 409);
    }
    const nextLabel = label.trim();
    if (!actorName(nextLabel) || Object.entries(bindings).some(([id, other]) => id !== actorId && actorName(other.label) === actorName(nextLabel))) {
        throw new MultihogStateError('Another roster actor owns that name.', 'MEMO_ACTOR_LABEL_CONFLICT', 409);
    }
    let changed = 0;
    const memo = String(tracker.currentMemo || '').replace(/\[(PARTY|BENCHED PARTY|COMBAT)\]([\s\S]*?)\[\/\1\]/gi, (block, tag, body) => {
        const renamed = body.split('\n').map(line => {
            const match = line.match(/^(\s*(?:[-*+•–—]\s*)?)(.+?)(:\s*[\d,]+(?:\/[\d,]+)?\s*HP\b.*)$/i);
            if (!match || actorName(match[2]) !== actorName(actor.label)) return line;
            changed++;
            return match[1] + nextLabel + match[3];
        }).join('\n');
        return `[${tag}]${renamed}[/${tag}]`;
    });
    if (!changed) throw new MultihogStateError('This actor has no renameable committed roster row.', 'MEMO_ACTOR_UNAVAILABLE', 409);
    return { memo, bindings: { ...bindings, [actorId]: { label: nextLabel } } };
}
