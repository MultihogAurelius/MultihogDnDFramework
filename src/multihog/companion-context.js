import crypto from 'node:crypto';
import fs from 'node:fs';
import { decode } from 'html-entities';
import { MultihogStateError } from './errors.js';
import { COMPANION_PERSONA, COMPANION_ACTION_TOOLS } from '../../public/scripts/multihog/companion-contract.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { resolveCampaignPlayer } from '../../public/scripts/extensions/multihog/src/state/player-identity.js';
import { GENERATION_AGENT_KINDS } from './generation-profile-selection.js';
import { COMPANION_CONTRACT } from './companion-run.js';
import { isCyoaEnabled, isLorebookAgentRuntimeActive, isLocationMappingEnabled } from '../../public/scripts/extensions/multihog/src/state/section-enabled.js';
import { cleanToolCallMessage, memoForGmContext } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { readStoredMap } from '../lorebooks/map-store.js';
import { findLatestDungeonLocation, formatDungeonMapForPlayer,
    locationContainsSiteRoot, normalizeDungeonLabel } from '../../public/scripts/extensions/multihog/dungeon-reality.js';

const documentation = new URL('../../public/scripts/extensions/multihog/docs/multihogDnDdoc.md', import.meta.url);
const checksum = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = message => { throw new MultihogStateError(message, 'INVALID_COMPANION_INTENT', 400); };

/** The client supplies a request, never a campaign transcript, map, system prompt or tool declaration. */
export function validateCompanionIntent(intent, scope = 'campaign') {
    const allowedKeys = scope === 'global' ? ['kind', 'text', 'history', 'profiles'] : ['kind', 'text', 'profiles'];
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)
        || intent.kind !== 'companion-turn' || Object.keys(intent).some(key => !allowedKeys.includes(key))
        || typeof intent.text !== 'string' || !intent.text.trim() || Buffer.byteLength(intent.text) > 32 * 1024
        || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(intent.text)) fail('Companion requires a bounded player request.');
    if (scope === 'global' && intent.history !== undefined) {
        if (!Array.isArray(intent.history) || intent.history.length > 100
            || Buffer.byteLength(JSON.stringify(intent.history)) > 512 * 1024
            || intent.history.some(message => !message || typeof message !== 'object' || Array.isArray(message)
                || Object.keys(message).some(key => key !== 'role' && key !== 'content')
                || !['user', 'assistant'].includes(message.role)
                || typeof message.content !== 'string'
                || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(message.content))) {
            fail('The temporary Companion transcript is malformed or exceeds its bounds.');
        }
    }
    if (intent.profiles !== undefined && (!intent.profiles || typeof intent.profiles !== 'object' || Array.isArray(intent.profiles)
        || Object.entries(intent.profiles).some(([kind, ref]) => !['narrator', ...GENERATION_AGENT_KINDS].includes(kind)
            || !ref || Object.keys(ref).some(key => !['id', 'revision'].includes(key)) || typeof ref.id !== 'string'
            || !ref.id.trim() || ref.id.length > 200 || !Number.isSafeInteger(ref.revision) || ref.revision < 1))) fail('Companion action profiles require inspected immutable profile references.');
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
export function buildCompanionPayload(intent, values, _main, { database, scope = 'campaign', chatId, components, inputRevisions }) {
    validateCompanionIntent(intent, scope);
    const settings = resolvePromptSettings(values);
    const preferences = settings.adventureCompanionPreferences || {};
    const window = preferences;
    const lookback = window.lookback ?? 5;
    if (!Number.isSafeInteger(lookback) || lookback < 0 || lookback > 10000
        || (window.lookbackAll !== undefined && typeof window.lookbackAll !== 'boolean')) fail('The committed story window is invalid.');
    for (const key of ['tutorialMode', 'injectMemo', 'injectLore', 'injectMap']) {
        if (preferences[key] !== undefined && typeof preferences[key] !== 'boolean') fail('The committed context preferences are invalid.');
    }
    let system = COMPANION_PERSONA;
    const append = (name, text) => { if (text) system += `\n\n--- ${name} ---\n${text}\n--- END ${name} ---`; };
    if (preferences.tutorialMode) {
        // Missing shipped documentation is a queue error, never model guesswork.
        const doc = fs.readFileSync(documentation, 'utf8');
        inputRevisions.companionDocumentation = checksum(doc);
        append('DOCUMENTATION', doc);
    }
    if (scope === 'global') {
        append('TEMPORARY CHAT MODE', 'No active SillyTavern chat or campaign is currently loaded. This Adventure Companion conversation is temporary and not saved. Story context, State Tracker, Lorebook Agent, Map Updater, and acting for the player are unavailable until a chat is opened.');
        const history = Array.isArray(intent.history) ? intent.history.map(({ role, content }) => ({ role, content })) : [];
        return {
            messages: [{ role: 'system', content: system }, ...history, { role: 'user', content: intent.text.trim() }],
            tools: [],
            policy: {
                macroExpansion: 'literal',
                outputCleanup: 'none',
                providerStreaming: true,
                resultContract: COMPANION_CONTRACT,
                temporary: true,
                allowedActions: {
                    command_state_tracker: false,
                    command_lorebook_agent: false,
                    command_map_updater: false,
                    act_for_user: false,
                },
            },
        };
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
    const scopeRow = database.prepare('SELECT revision, state_json FROM scope_state WHERE scope_id = ?').get(scopeId);
    const state = JSON.parse(scopeRow?.state_json || '{}');
    const activeIds = new Set(['activeRouterKeys', 'keywordActivatedKeys', 'activeWorldKeys', 'pinnedRouterKeys']
        .flatMap(key => Array.isArray(state[key]) ? state[key] : []));
    const entries = database.prepare(`SELECT e.id AS row_id, e.public_id, e.label, e.content, e.revision FROM entries e
        JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ? ORDER BY e.id`).all(scopeId);
    const active = preferences.injectLore === false ? [] : entries.filter(entry => activeIds.has(entry.public_id));
    const lore = active.map(entry => {
        const visible = String(entry.content || '').trim();
        return visible ? `### ${entry.public_id} | ${entry.label}\n${visible}` : '';
    }).filter(Boolean).join('\n\n');

    const location = findLatestDungeonLocation(messages);
    const maps = preferences.injectMap === false ? [] : entries.flatMap(entry => {
        const stored = readStoredMap(database, entry.row_id);
        const document = stored?.document;
        if (!document) return [];
        const root = document.site || entry.label;
        return location && locationContainsSiteRoot(location, root) ? [{ entry, document, root }] : [];
    }).sort((a, b) => normalizeDungeonLabel(b.root).length - normalizeDungeonLabel(a.root).length);
    if (maps[0] && maps.slice(1).some(map => normalizeDungeonLabel(map.root) === normalizeDungeonLabel(maps[0].root))) {
        throw new MultihogStateError('More than one scoped map has this canonical site name.', 'MAP_SITE_AMBIGUOUS', 409);
    }
    inputRevisions.companionLore = { scopeId, revision: Number(scopeRow?.revision || 0),
        entries: active.map(entry => ({ id: entry.public_id, revision: entry.revision })),
        mapId: maps[0]?.entry.public_id || null, mapRevision: maps[0]?.entry.revision || null,
        checksum: checksum({ active, map: maps[0] || null }) };
    append('CURRENT STORY CONTEXT', story);
    if (preferences.injectMemo !== false) append('STATE TRACKER', memoForGmContext(components.tracker.value.currentMemo || '', { modules: settings.modules || {} }));
    append('LOREBOOK', lore);
    if (preferences.injectMap !== false) append('ACTIVE SITE MAP', maps[0]
        ? `Player-facing knowledge only: unrevealed rooms, traps and occupants are unknown.\n${formatDungeonMapForPlayer(maps[0].document, location)}`
        : 'The party is not inside a mapped site right now.');
    const tail = messages.at(-1);
    const choiceBlock = isCyoaEnabled(settings) && tail && !tail.is_user && !tail.is_system
        ? String(tail.mes || tail.content || '').match(/<choices\b[^>]*>([\s\S]*?)<\/choices>/i)?.[1] : '';
    const choices = choiceBlock ? [...choiceBlock.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)]
        .filter(match => !/(?:^|\s)disabled(?:\s|=|$)/i.test(match[1]))
        .map(match => decode(match[2].replace(/<[^>]*>/g, '')).trim()).filter(Boolean) : [];
    if (choices.length > 50 || choices.some(choice => Buffer.byteLength(choice) > 32 * 1024)) fail('Committed choices exceed the Companion action bounds.');
    const choiceSnapshot = choices.length ? { messageId: tail.id, messageRevision: tail.revision,
        variantId: database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?').get(tail.id)?.variant_id || null, choices } : null;
    append('PLAYER ACTION CAPABILITY', `For an explicitly requested player turn, provide concise action_text and organic commentary.${choices.length
        ? ` Alternatively use choice_index from these current committed choices:\n${choices.map((choice, index) => `${index + 1}. ${choice}`).join('\n')}` : ' No indexed choices are supplied.'}`);
    const history = historyFor(components.companion);
    inputRevisions.companion = components.companion.revision;
    const profiles = {};
    for (const [kind, ref] of Object.entries(intent.profiles || {})) {
        const row = database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?').get(ref.id);
        if (!row || Number(row.revision) !== ref.revision) throw new MultihogStateError('A Companion action profile changed or disappeared.', 'REVISION_CONFLICT', 409);
        profiles[kind] = { id: row.id, name: row.name, provider: row.provider, revision: Number(row.revision),
            config: JSON.parse(row.config_json), secretRefs: JSON.parse(row.secret_refs_json) };
    }
    return { messages: [{ role: 'system', content: system }, ...history, { role: 'user', content: intent.text.trim() }],
        tools: structuredClone(COMPANION_ACTION_TOOLS), policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true,
            resultContract: COMPANION_CONTRACT, companionRevision: components.companion.revision + 1, profiles,
            allowedActions: { command_state_tracker: settings.enabled && !settings.paused,
                command_lorebook_agent: isLorebookAgentRuntimeActive(settings) && !settings.paused,
                command_map_updater: isLocationMappingEnabled(settings) && !settings.paused, act_for_user: true },
            choiceSnapshot, playerName: resolveCampaignPlayer(components.tracker.value).name || 'Player' } };
}
