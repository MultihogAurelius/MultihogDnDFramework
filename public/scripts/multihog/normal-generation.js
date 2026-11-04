import { foregroundInstruction } from './foreground-instruction.js';
/** Explicit normal-generation intent. An empty send never invents a user message. */
export function submitNormalGeneration({ messages, identity, submit, text = '', source = 'generate:normal', speakerAvatar, hasAttachments = false, options = {} }) {
    if (identity?.state !== 'loaded' || !identity.chatId) {
        throw Object.assign(new Error('Load a chat before generating.'), { code: 'LOAD_TOKEN_REQUIRED' });
    }
    const instruction = foregroundInstruction(options);
    if (typeof text !== 'string') throw new TypeError('Generation input must be text.');
    const request = { source, ...(speakerAvatar !== undefined ? { speakerAvatar } : {}), ...(instruction ? { instruction } : {}), ...(options.signal ? { callerSignal: options.signal } : {}), ...(options.skipWIAN ? { skipWIAN: true } : {}) };
    if (text || hasAttachments) return submit({ ...request, text });
    const target = messages.at(-1);
    if (target && (target.is_system || typeof target.message_id !== 'string')) {
        throw Object.assign(new Error('A committed conversation target is required.'), { code: 'GENERATION_TARGET_REQUIRED' });
    }
    return submit({ ...request, mode: 'reply', targetMessageId: target?.message_id ?? null });
}
