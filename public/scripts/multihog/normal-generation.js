/** Explicit normal-generation intent. An empty send never invents a user message. */
export function submitNormalGeneration({ messages, identity, submit, text = '', source = 'generate:normal', options = {} }) {
    if (identity?.state !== 'loaded' || !identity.chatId) {
        throw Object.assign(new Error('Load a chat before generating.'), { code: 'LOAD_TOKEN_REQUIRED' });
    }
    if (Object.values(options).some(value => value != null && value !== false && value !== 0)) {
        throw Object.assign(new Error('These generation options are not supported by the durable generation service.'),
            { code: 'GENERATION_OPTIONS_UNSUPPORTED' });
    }
    if (typeof text !== 'string') throw new TypeError('Generation input must be text.');
    if (text) return submit({ source, text });
    const target = messages.at(-1);
    if (target && (target.is_system || typeof target.message_id !== 'string')) {
        throw Object.assign(new Error('A committed conversation target is required.'), { code: 'GENERATION_TARGET_REQUIRED' });
    }
    return submit({ source, mode: 'reply', targetMessageId: target?.message_id ?? null });
}
