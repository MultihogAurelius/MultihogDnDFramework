import { ChatStateError } from '../chat-state/errors.js';
import { hydrateRuntimeView } from '../../public/scripts/extensions/multihog/src/state/state-hydration.js';
import { findNthUserMessageStartIdx, formatAgentChatLogFromIndex }
    from '../../public/scripts/extensions/multihog/memo-processor.js';

export function validateManualLorebookOptions(value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['mode', 'instruction', 'lookback'].includes(key))) {
        throw new ChatStateError('Invalid manual Lorebook Agent options.', 'INVALID_AGENT_OPTIONS', 400);
    }
    const { mode = 'update', instruction = '', lookback = null } = value;
    if (!['update', 'direct'].includes(mode) || typeof instruction !== 'string'
        || Buffer.byteLength(instruction) > 64 * 1024 || (mode === 'direct' && !instruction.trim())
        || (lookback !== null && (!Number.isSafeInteger(lookback) || lookback < 0 || lookback > 10000))) {
        throw new ChatStateError('Invalid manual Lorebook Agent instruction or lookback.', 'INVALID_AGENT_OPTIONS', 400);
    }
    return { mode, instruction: instruction.trim(), lookback };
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
    const messages = database.prepare('SELECT message_id, payload_json FROM chat_messages WHERE chat_id = ? ORDER BY ordinal')
        .all(chatId).map(row => ({ ...JSON.parse(row.payload_json), message_id: row.message_id }));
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
    const plan = { ...intent, scopeId: String(settings.lorebookScopeId || chatId),
        narrative: formatAgentChatLogFromIndex(messages, start, Boolean(settings.routerIncludeHidden), sinceLastRun),
        messageIds: messages.slice(start).map(message => message.message_id), messageCount: messages.length };
    if (Buffer.byteLength(JSON.stringify(plan)) > 8 * 1024 * 1024) {
        throw new ChatStateError('The Lorebook Agent story window is too large. Choose a smaller lookback.', 'AGENT_PLAN_TOO_LARGE', 413);
    }
    return plan;
}
