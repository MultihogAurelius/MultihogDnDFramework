import { getChatIdentity, getChatViewSignal } from './chat-state-client.js';
import { getRequestHeaders } from '../script.js';

/** One read-only inspector belongs to the loaded chat/revision captured before its first await. */
export function createPromptInspectionReader({ identity = getChatIdentity, signal = getChatViewSignal,
    headers = getRequestHeaders, fetchImpl = globalThis.fetch } = {}) {
    const loaded = identity(), target = { state: loaded.state, chatId: loaded.chatId, revision: loaded.revision, loadToken: loaded.loadToken }, fence = signal();
    const assertCurrent = () => {
        const current = identity();
        if (fence.aborted || target.state !== 'loaded' || !target.chatId || !target.loadToken
            || current.state !== 'loaded' || current.chatId !== target.chatId || current.revision !== target.revision) {
            throw Object.assign(new Error('The inspected chat changed. Reopen the message prompt.'), { code: 'CHAT_CHANGED' });
        }
    };
    return { assertCurrent, async read(messageId) {
        assertCurrent();
        if (typeof messageId !== 'string' || !messageId) throw new TypeError('An immutable message ID is required.');
        const response = await fetchImpl('/api/generation/prompts/read', { method: 'POST', headers: headers(), signal: fence,
            body: JSON.stringify({ chatId: target.chatId, expectedRevision: target.revision, loadToken: target.loadToken, messageId }) });
        const result = await response.json(); assertCurrent();
        if (!response.ok) throw Object.assign(new Error(result.error || 'The retained prompt could not be read.'), { code: result.code, status: response.status });
        if (result.chatId !== target.chatId || result.chatRevision !== target.revision || result.messageId !== messageId
            || typeof result.available !== 'boolean' || (result.available && (typeof result.variantId !== 'string'
                || !Array.isArray(result.messages) || !Array.isArray(result.contributions) || !Array.isArray(result.toolTranscript)))) {
            throw new Error('The server returned an invalid prompt inspection.');
        }
        return result;
    } };
}
