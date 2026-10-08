import { ChatStateError } from '../chat-state/errors.js';
import { hydrateRuntimeView } from '../../public/scripts/extensions/multihog/src/state/state-hydration.js';
import { findNthUserMessageStartIdx, formatAgentChatLogFromIndex }
    from '../../public/scripts/extensions/multihog/memo-processor.js';
import { measurePromptText } from './prompt-accounting.js';
import { composeLorebookAgentPrompt } from './lorebook-agent-prompt.js';
import { lorebookVisibleContent } from './lorebook-agent-context.js';

export function validateManualLorebookOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['mode', 'instruction', 'lookback', 'entryIds'].includes(key))) {
        throw new ChatStateError('Invalid manual Lorebook Agent options.', 'INVALID_AGENT_OPTIONS', 400);
    }
    const { mode = 'update', instruction = '', lookback = null, entryIds = null } = value;
    if (!['update', 'direct', 'cleanup', 'audit'].includes(mode) || typeof instruction !== 'string'
        || Buffer.byteLength(instruction) > 64 * 1024 || (mode === 'direct' && !instruction.trim())
        || (lookback !== null && (!Number.isSafeInteger(lookback) || lookback < 0 || lookback > 10000))
        || (mode === 'audit' && lookback !== null)
        || (entryIds !== null && (mode !== 'cleanup' || !Array.isArray(entryIds) || !entryIds.length || entryIds.length > 256
            || entryIds.some(id => typeof id !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(id))
            || new Set(entryIds).size !== entryIds.length))) {
        throw new ChatStateError('Invalid manual Lorebook Agent instruction or lookback.', 'INVALID_AGENT_OPTIONS', 400);
    }
    return { mode, instruction: instruction.trim(), lookback, ...(mode === 'cleanup' ? { entryIds } : {}) };
}

/** Freeze the requested committed story window, never a browser-supplied transcript. */
export function composeManualLorebookPlan(database, chatId, intent) {
    const settings = {};
    for (const row of database.prepare(`SELECT payload FROM multihog_components
        WHERE (scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config')
        OR (scope_type = 'campaign' AND scope_id = ? AND component_name IN ('campaign-config','scheduler'))
        ORDER BY CASE WHEN scope_type = 'global' THEN 0 ELSE 1 END`).all(chatId)) {
        Object.assign(settings, JSON.parse(row.payload));
    }
    hydrateRuntimeView(settings);
    if (settings.routerBasicMode) {
        throw new ChatStateError('Legacy tag-based Lorebook mode is retired. Turn off Basic Mode to use the first-party Agent.',
            'LEGACY_LOREBOOK_MODE_UNSUPPORTED', 409);
    }
    const scopeId = String(settings.lorebookScopeId || chatId);
    if (intent.mode === 'cleanup') {
        const rows = database.prepare(`SELECT e.public_id AS id, e.revision, e.content FROM entries e
            JOIN scope_books s ON s.lorebook_id = e.lorebook_id JOIN lorebooks b ON b.id = e.lorebook_id
            WHERE s.scope_id = ? AND upper(e.category) != 'WORLD' AND lower(b.name) NOT LIKE '%\\_skeleton' ESCAPE '\\'
            ORDER BY e.id`).all(scopeId);
        const eligible = new Set(rows.map(row => row.id));
        if (intent.entryIds?.some(id => !eligible.has(id))) {
            throw new ChatStateError('Cleanup targets must be eligible entries in this campaign.', 'LORE_SCOPE_CONFLICT', 409);
        }
        const threshold = Math.max(1, Number(settings.routerCleanupTokenThreshold) || 300);
        const selected = rows.filter(row => intent.entryIds ? intent.entryIds.includes(row.id)
            : settings.routerCleanupUseThreshold === false
                || Math.ceil(lorebookVisibleContent(row.content).length / 4) >= threshold);
        if (selected.length > 256) {
            throw new ChatStateError('Select at most 256 entries for cleanup.', 'AGENT_PLAN_TOO_LARGE', 413);
        }
        return { ...intent, scopeId, candidates: selected.map(({ id, revision }) => ({ id, revision })),
            narrative: '', messageIds: [], messageCount: 0 };
    }
    const messages = database.prepare('SELECT message_id, payload_json FROM chat_messages WHERE chat_id = ? ORDER BY ordinal')
        .all(chatId).map(row => ({ ...JSON.parse(row.payload_json), message_id: row.message_id }));
    if (intent.mode === 'audit') return composeLorebookAudit(database, settings, chatId, scopeId, intent, messages);
    let start;
    let sinceLastRun = false;
    if (intent.lookback !== null) {
        start = intent.lookback === 0 ? messages.length : findNthUserMessageStartIdx(messages, intent.lookback);
    } else if (settings.routerLookbackSinceLastRun !== false) {
        const watermark = Math.max(0, Number(settings.routerLastRunChatLength) || 0);
        start = watermark <= messages.length ? watermark : 0;
        sinceLastRun = true;
    } else {
        start = findNthUserMessageStartIdx(messages, settings.routerLookbackSinceLastUser
            ? 1 : Math.max(1, Number(settings.routerLookback) || 4));
    }
    const plan = { ...intent, scopeId,
        narrative: formatAgentChatLogFromIndex(messages, start, Boolean(settings.routerIncludeHidden), sinceLastRun),
        messageIds: messages.slice(start).map(message => message.message_id), messageCount: messages.length };
    if (Buffer.byteLength(JSON.stringify(plan)) > 8 * 1024 * 1024) {
        throw new ChatStateError('The Lorebook Agent story window is too large. Choose a smaller lookback.', 'AGENT_PLAN_TOO_LARGE', 413);
    }
    return plan;
}

/** One immutable narrative plan, with sequential jobs rather than a browser-owned loop. */
function composeLorebookAudit(database, settings, chatId, scopeId, intent, messages) {
    const categories = [...new Set([...Object.values(settings.routerModules || {}), ...(settings.routerCustomTags || [])]
        .filter(module => module?.enabled !== false && module?.tag).map(module => String(module.tag).toUpperCase()))];
    const { system } = composeLorebookAgentPrompt({ settings, manual: true, categories, npcBook: 'NPCs', locationBook: 'Locations' });
    const scope = JSON.parse(database.prepare('SELECT state_json FROM scope_state WHERE scope_id = ?').get(scopeId)?.state_json || '{}');
    const active = new Set(['activeRouterKeys', 'keywordActivatedKeys', 'pinnedRouterKeys'].flatMap(key => scope[key] || []));
    const activeIds = [...active];
    const rows = database.prepare(`SELECT e.id, e.public_id, e.label,
        CASE WHEN e.public_id IN (${activeIds.length ? activeIds.map(() => '?').join(',') : 'NULL'}) THEN e.content ELSE '' END AS content
        FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id JOIN lorebooks b ON b.id = e.lorebook_id
        WHERE s.scope_id = ? AND lower(b.name) NOT LIKE '%\\_skeleton' ESCAPE '\\' ORDER BY e.id`).all(...activeIds, scopeId);
    const keys = database.prepare('SELECT value FROM entry_keywords WHERE entry_id = ? ORDER BY kind, ordinal');
    const catalogContext = rows.map(row => active.has(row.public_id) ? `${row.public_id} ${row.label}\n${lorebookVisibleContent(row.content)}`
        : `${row.public_id} | ${row.label} | ${keys.all(row.id).map(key => key.value).join('; ')}`).join('\n');
    const tracker = JSON.parse(database.prepare(`SELECT payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`).get(chatId)?.payload || '{}');
    const contextTokens = Math.max(4000, Math.min(1_000_000, Number(settings.fullAuditMaxTokens) || 32000));
    const overhead = measurePromptText(`${system}\n${catalogContext}\n${tracker.currentMemo || ''}\n${tracker.playerCharacter?.bio || ''}\n${intent.instruction}`).textTokens;
    // Leave room for tools, observations, output and lore added by preceding chunks.
    const budget = contextTokens - overhead - Math.max(3000, Math.ceil(contextTokens * 0.25));
    if (budget < 1000) throw new ChatStateError('The lore catalog and instructions leave too little full-audit context. Increase the configured budget.',
        'AGENT_PLAN_TOO_LARGE', 413);
    const chunks = [];
    let lines = [], ids = [], used = 0;
    const flush = () => {
        if (lines.length) chunks.push({ narrative: lines.join('\n\n'), messageIds: ids });
        lines = []; ids = []; used = 0;
    };
    for (const message of messages) {
        const line = formatAgentChatLogFromIndex([message], 0, Boolean(settings.routerIncludeHidden), false);
        if (!line.trim()) continue;
        const tokens = measurePromptText(line).textTokens;
        if (tokens > budget) throw new ChatStateError('One message exceeds the Lorebook full-audit context budget. Increase that budget before retrying.',
            'AGENT_PLAN_TOO_LARGE', 413);
        if (used + tokens > budget) flush();
        lines.push(line); ids.push(message.message_id); used += tokens;
    }
    flush();
    if (!chunks.length) chunks.push({ narrative: '', messageIds: [] });
    const plan = { ...intent, scopeId, chunks, contextTokens, messageCount: messages.length };
    if (chunks.length > 256 || Buffer.byteLength(JSON.stringify(plan)) > 8 * 1024 * 1024) {
        throw new ChatStateError('The Lorebook full audit exceeds its bounded plan size.', 'AGENT_PLAN_TOO_LARGE', 413);
    }
    return plan;
}
