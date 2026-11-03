/** Regeneration creates a new server-owned variant; it never deletes the committed reply. */
export function regenerateCommittedReply({ messages, identity, submit, options = {} }) {
    if (identity?.state !== 'loaded' || !identity.chatId) throw Object.assign(new Error('Load a chat before regenerating.'), { code: 'LOAD_TOKEN_REQUIRED' });
    if (Object.values(options).some(value => value != null && value !== false && value !== 0)) {
        throw Object.assign(new Error('These regeneration options are not supported by the durable generation service.'), { code: 'GENERATION_OPTIONS_UNSUPPORTED' });
    }
    const target = Array.isArray(messages) ? messages.at(-1) : null;
    if (!target || target.is_user || target.is_system || typeof target.message_id !== 'string') {
        throw Object.assign(new Error('Select a committed assistant reply before regenerating.'), { code: 'GENERATION_TARGET_REQUIRED' });
    }
    return submit({ source: 'regenerate', mode: 'swipe', targetMessageId: target.message_id });
}
