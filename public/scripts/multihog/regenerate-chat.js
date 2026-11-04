import { foregroundInstruction } from './foreground-instruction.js';
/** Regenerate/Continue capture a committed target; neither edits the transcript before acknowledgement. */
export function regenerateCommittedReply({ messages, identity, submit, options = {}, mode = 'regenerate' }) {
    if (!['regenerate', 'continue'].includes(mode)) throw Object.assign(new Error('Unsupported generation intent.'), { code: 'GENERATION_OPTIONS_UNSUPPORTED' });
    if (identity?.state !== 'loaded' || !identity.chatId) throw Object.assign(new Error('Load a chat before generating.'), { code: 'LOAD_TOKEN_REQUIRED' });
    const instruction = foregroundInstruction(options);
    const target = Array.isArray(messages) ? messages.at(-1) : null;
    if (!target || (mode === 'continue' && target.is_user) || target.is_system || typeof target.message_id !== 'string') {
        throw Object.assign(new Error('A committed message of the appropriate role is required.'), { code: 'GENERATION_TARGET_REQUIRED' });
    }
    return submit({ ...(instruction ? { instruction } : {}), ...(options.signal ? { callerSignal: options.signal } : {}), ...(options.skipWIAN ? { skipWIAN: true } : {}), source: mode, mode: mode === 'continue' ? 'continue' : target.is_user ? 'reply' : 'swipe', targetMessageId: target.message_id });
}
