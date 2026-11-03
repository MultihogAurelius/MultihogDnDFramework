/** Regenerate/Continue capture a committed target; neither edits the transcript before acknowledgement. */
export function regenerateCommittedReply({ messages, identity, submit, options = {}, mode = 'regenerate' }) {
    if (!['regenerate', 'continue'].includes(mode)) throw Object.assign(new Error('Unsupported generation intent.'), { code: 'GENERATION_OPTIONS_UNSUPPORTED' });
    if (identity?.state !== 'loaded' || !identity.chatId) throw Object.assign(new Error('Load a chat before generating.'), { code: 'LOAD_TOKEN_REQUIRED' });
    if (Object.values(options).some(value => value != null && value !== false && value !== 0)) {
        throw Object.assign(new Error('These generation options are not supported by the durable generation service.'), { code: 'GENERATION_OPTIONS_UNSUPPORTED' });
    }
    const target = Array.isArray(messages) ? messages.at(-1) : null;
    if (!target || (mode === 'continue' && target.is_user) || target.is_system || typeof target.message_id !== 'string') {
        throw Object.assign(new Error('A committed message of the appropriate role is required.'), { code: 'GENERATION_TARGET_REQUIRED' });
    }
    return submit({ source: mode, mode: mode === 'continue' ? 'continue' : target.is_user ? 'reply' : 'swipe', targetMessageId: target.message_id });
}
