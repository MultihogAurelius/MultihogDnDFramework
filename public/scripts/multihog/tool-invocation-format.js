export const TOOL_SYSTEM_NAME = 'SillyTavern System';
export const TOOL_SYSTEM_AVATAR = 'img/five.png';

const HTML_ESCAPES = Object.freeze({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    '\'': '&#39;',
});

function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
}

/**
 * Tries to parse a string as JSON, returning the original value if parsing fails.
 * @param {any} value
 * @returns {any}
 */
export function tryParseToolJson(value) {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

/**
 * Groups tool names by occurrence count in first-seen order.
 * @param {string[]} toolNames
 * @returns {string}
 */
export function groupToolNames(toolNames) {
    const counts = new Map();
    for (const raw of toolNames || []) {
        const name = String(raw || '');
        counts.set(name, (counts.get(name) || 0) + 1);
    }
    return [...counts.entries()]
        .map(([name, count]) => (count > 1 ? `${name} (${count})` : name))
        .join(', ');
}

/**
 * Resolves the SillyTavern displayName for a first-party Narrator tool.
 * @param {string} name
 * @param {object?} [promptSnapshot]
 * @returns {string}
 */
export function resolveToolDisplayName(name, promptSnapshot = null) {
    if (name === 'RollTheDice') {
        const schema = Array.isArray(promptSnapshot?.diceTools)
            ? promptSnapshot.diceTools.find(item => item?.function?.name === 'RollTheDice')
            : null;
        const required = schema?.function?.parameters?.required;
        const legacyFromSchema = Array.isArray(required) && !required.includes('dc');
        const legacyFromConfig = promptSnapshot?.components?.['global-config']?.value?.legacyDiceNaming === true;
        const allTools = promptSnapshot?.diceTools?.some?.(item => item?.function?.name === 'RollFlat');
        return (legacyFromSchema || (legacyFromConfig && !allTools)) ? 'Dice Roll' : 'Dice Roll (with DC)';
    }
    if (name === 'RollFlat') return 'Dice Roll (flat)';
    if (name === 'RollTheDiceD100') return 'Dice Roll d100 (with DC)';
    if (name === 'CreateAreaMap') return 'Map Architect';
    return String(name || '');
}

/**
 * Formats an array of ToolInvocation objects into SillyTavern's collapsible drawer HTML.
 * @param {Array<object>} invocations
 * @returns {string}
 */
export function formatToolInvocationMessage(invocations) {
    const data = structuredClone(Array.isArray(invocations) ? invocations : []);
    for (const item of data) {
        if (!item || typeof item !== 'object') continue;
        item.parameters = tryParseToolJson(item.parameters);
        item.result = tryParseToolJson(item.result);
    }
    const toolNames = data.map(item => item?.displayName || item?.name || '');
    const summary = `Tool calls: ${groupToolNames(toolNames)}`;
    const jsonText = JSON.stringify(data, null, 2);
    return `<details><summary>${escapeHtml(summary)}</summary><pre><code class="language-json">${escapeHtml(jsonText)}</code></pre></details>`;
}

/**
 * Builds the smallSysMes / toolCall system chat message for a completed tool round.
 * @param {Array<object>} invocations
 * @param {object} [options]
 * @returns {object}
 */
export function buildToolInvocationMessage(invocations, {
    api = '',
    model = '',
    sendDate = Date.now(),
    sourceRunId = null,
    messageId = null,
} = {}) {
    return {
        ...(messageId ? { message_id: messageId } : {}),
        name: TOOL_SYSTEM_NAME,
        force_avatar: TOOL_SYSTEM_AVATAR,
        is_system: true,
        is_user: false,
        send_date: sendDate,
        mes: formatToolInvocationMessage(invocations),
        extra: {
            isSmallSys: true,
            tool_invocations: invocations,
            ...(api ? { api } : {}),
            ...(model ? { model } : {}),
            ...(sourceRunId ? { source_run_id: sourceRunId } : {}),
        },
    };
}
