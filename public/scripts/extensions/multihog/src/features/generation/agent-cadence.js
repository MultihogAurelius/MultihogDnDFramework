/**
 * Browser mirrors of the server-owned post-turn cadence rules. The server
 * decides when a pass runs from the campaign scheduler watermarks; the panel
 * reads the same watermarks so its countdown matches the next real pass.
 */

/** User turns remaining before the Lorebook Agent pass is due (lorebook-agent-executor dueForPass). */
export function lorebookAgentTurnsUntilDue(messages, settings = {}) {
    const chat = Array.isArray(messages) ? messages : [];
    const runEvery = Math.max(1, Number(settings.routerRunEvery) || 1);
    let watermark = Math.max(0, Number(settings.routerLastRunChatLength) || 0);
    if (watermark > chat.length) watermark = 0;
    const userTurns = chat.slice(watermark).filter(message => message?.is_user).length;
    return Math.max(0, runEvery - userTurns);
}

/** Messages remaining before the Map Updater pass is due (map-updater-executor cadenceDue). */
export function mapUpdaterMessagesUntilDue(messages, settings = {}) {
    const chatLength = Array.isArray(messages) ? messages.length : 0;
    const runEvery = Math.max(1, Number(settings.mapUpdaterRunEvery) || 1);
    const lastLength = Number(settings.mapUpdaterLastRunChatLength) || 0;
    if (lastLength <= 0) return 0;
    return Math.max(0, runEvery - (chatLength - lastLength));
}
