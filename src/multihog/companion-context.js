import crypto from 'node:crypto';
import fs from 'node:fs';
import { MultihogStateError } from './errors.js';
import { COMPANION_PERSONA, COMPANION_ACTION_TOOLS } from '../../public/scripts/multihog/companion-contract.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { cleanToolCallMessage, memoForGmContext } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { extractDungeonMapSection, findLatestDungeonLocation, formatDungeonMapForPlayer,
    locationContainsSiteRoot, normalizeDungeonLabel, parseDungeonMapDocument,
    stripDungeonMapSection } from '../../public/scripts/extensions/multihog/dungeon-reality.js';

const documentation = new URL('../../public/scripts/extensions/multihog/docs/multihogDnDdoc.md', import.meta.url);
const checksum = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = message => { throw new MultihogStateError(message, 'INVALID_COMPANION_INTENT', 400); };

/** The client supplies a request, never a transcript, map, system prompt or tool declaration. */
export function validateCompanionIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)
        || intent.kind !== 'companion-turn' || Object.keys(intent).some(key => !['kind', 'text'].includes(key))
        || typeof intent.text !== 'string' || !intent.text.trim() || Buffer.byteLength(intent.text) > 32 * 1024
        || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(intent.text)) fail('Companion requires a bounded player request.');
}

function historyFor(component) {
    const history = component.value.adventureCompanion?.history ?? [];
    if (!Array.isArray(history) || history.length > 100 || Buffer.byteLength(JSON.stringify(history)) > 512 * 1024
        || history.some(message => !message || !['user', 'assistant'].includes(message.role) || typeof message.content !== 'string')) {
        fail('The committed Companion transcript is malformed or exceeds its bounds.');
    }
    return history.map(({ role, content }) => ({ role, content }));
}

/** Freeze the committed context while queueUtilityRun owns its synchronous transaction. */
export function buildCompanionPayload(intent, values, _main, { database, chatId, components, inputRevisions }) {
    validateCompanionIntent(intent);
    const settings = resolvePromptSettings(values);
    const preferences = settings.adventureCompanionPreferences || {};
    const window = preferences;
    const lookback = window.lookback ?? 5;
    if (!Number.isSafeInteger(lookback) || lookback < 0 || lookback > 10000
        || (window.lookbackAll !== undefined && typeof window.lookbackAll !== 'boolean')) fail('The committed story window is invalid.');
    for (const key of ['tutorialMode', 'injectMemo', 'injectLore', 'injectMap']) {
        if (preferences[key] !== undefined && typeof preferences[key] !== 'boolean') fail('The committed context preferences are invalid.');
    }
    const messages = database.prepare('SELECT message_id AS id, revision, payload_json FROM chat_messages WHERE chat_id = ? ORDER BY ordinal')
        .all(chatId).map(row => ({ ...JSON.parse(row.payload_json), id: row.id, revision: row.revision }));
    const selected = window.lookbackAll ? messages : lookback ? messages.slice(-lookback) : [];
    const story = selected.filter(message => !message.is_system).map(message => {
        const content = cleanToolCallMessage(String(message.mes || message.content || ''));
        return content?.trim() ? `${message.is_user ? 'Player' : message.name || 'Narrator'}: ${content.trim()}` : '';
    }).filter(Boolean).join('\n\n');
    inputRevisions.companionStory = selected.map(({ id, revision }) => ({ id, revision }));

    const scopeId = String(components['campaign-config'].value.lorebookScopeId || chatId);
    const scope = database.prepare('SELECT revision, state_json FROM scope_state WHERE scope_id = ?').get(scopeId);
    const state = JSON.parse(scope?.state_json || '{}');
    const activeIds = new Set(['activeRouterKeys', 'keywordActivatedKeys', 'activeWorldKeys', 'pinnedRouterKeys']
        .flatMap(key => Array.isArray(state[key]) ? state[key] : []));
    const entries = database.prepare(`SELECT e.public_id, e.label, e.content, e.revision FROM entries e
        JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ? ORDER BY e.id`).all(scopeId);
    const active = preferences.injectLore === false ? [] : entries.filter(entry => activeIds.has(entry.public_id));
    const lore = active.map(entry => {
        const visible = stripDungeonMapSection(entry.content).trim();
        return visible ? `### ${entry.public_id} | ${entry.label}\n${visible}` : '';
    }).filter(Boolean).join('\n\n');

    const location = findLatestDungeonLocation(messages);
    const maps = preferences.injectMap === false ? [] : entries.flatMap(entry => {
        const body = extractDungeonMapSection(entry.content);
        if (!body) return [];
        const document = parseDungeonMapDocument(body, entry.label).document;
        const root = document?.site || entry.label;
        return document && location && locationContainsSiteRoot(location, root) ? [{ entry, document, root }] : [];
    }).sort((a, b) => normalizeDungeonLabel(b.root).length - normalizeDungeonLabel(a.root).length);
    if (maps[0] && maps.slice(1).some(map => normalizeDungeonLabel(map.root) === normalizeDungeonLabel(maps[0].root))) {
        throw new MultihogStateError('More than one scoped map has this canonical site name.', 'MAP_SITE_AMBIGUOUS', 409);
    }
    inputRevisions.companionLore = { scopeId, revision: Number(scope?.revision || 0),
        entries: active.map(entry => ({ id: entry.public_id, revision: entry.revision })),
        mapId: maps[0]?.entry.public_id || null, mapRevision: maps[0]?.entry.revision || null,
        checksum: checksum({ active, map: maps[0] || null }) };
    let system = COMPANION_PERSONA;
    const append = (name, text) => { if (text) system += `\n\n--- ${name} ---\n${text}\n--- END ${name} ---`; };
    if (preferences.tutorialMode) {
        // Missing shipped documentation is a queue error, never model guesswork.
        const doc = fs.readFileSync(documentation, 'utf8');
        inputRevisions.companionDocumentation = checksum(doc);
        append('DOCUMENTATION', doc);
    }
    append('CURRENT STORY CONTEXT', story);
    if (preferences.injectMemo !== false) append('STATE TRACKER', memoForGmContext(components.tracker.value.currentMemo || ''));
    append('LOREBOOK', lore);
    if (preferences.injectMap !== false) append('ACTIVE SITE MAP', maps[0]
        ? `Player-facing knowledge only: unrevealed rooms, traps and occupants are unknown.\n${formatDungeonMapForPlayer(maps[0].document, location)}`
        : 'The party is not inside a mapped site right now.');
    // Until the server-owned action executor resolves a message/variant choice,
    // do not offer browser DOM ordinals as durable choice identities.
    append('PLAYER ACTION CAPABILITY', 'For an explicitly requested player turn, provide concise action_text and organic commentary. No indexed choices are supplied.');
    const history = historyFor(components.companion);
    inputRevisions.companion = components.companion.revision;
    return { messages: [{ role: 'system', content: system }, ...history, { role: 'user', content: intent.text.trim() }],
        tools: structuredClone(COMPANION_ACTION_TOOLS), policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true } };
}
