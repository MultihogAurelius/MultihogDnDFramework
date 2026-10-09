import { MultihogStateError } from './errors.js';

/** Collect bounded prose/JSON only. Iterator exhaustion is not provider completion. */
export async function collectModelText(provider, request, { errorPrefix,
    maxContextBytes = 8 * 1024 * 1024, maxOutputBytes = 2 * 1024 * 1024 } = {}) {
    const fail = (message, suffix, status = 502) => new MultihogStateError(message, `${errorPrefix}_${suffix}`, status);
    request.signal?.throwIfAborted();
    const contextBytes = (request.messages || []).reduce((bytes, message) => bytes
        + Buffer.byteLength(typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? ''), 'utf8'), 0);
    if (contextBytes > maxContextBytes) throw fail('Model context exceeds the request limit. Reduce the selected context.', 'CONTEXT_TOO_LARGE', 413);
    let output = '', bytes = 0, completed = false;
    for await (const event of provider.dispatch(request)) {
        request.signal?.throwIfAborted();
        if (event.type === 'delta' && event.text) {
            bytes += Buffer.byteLength(event.text, 'utf8');
            if (bytes > maxOutputBytes) throw fail('Model output exceeds the response limit.', 'RESPONSE_TOO_LARGE');
            output += event.text;
        }
        if (event.type === 'tool_call') throw fail('This model pass cannot request tools.', 'UNEXPECTED_TOOL_CALL');
        if (event.type === 'done') {
            if (['length', 'max_tokens', 'content_filter'].includes(event.finishReason)) throw fail('Model output did not complete.', 'INCOMPLETE');
            completed = true;
        }
    }
    request.signal?.throwIfAborted();
    if (!completed) throw fail('Model output ended without provider completion.', 'INCOMPLETE');
    if (!output.trim()) throw fail('Model output is empty.', 'EMPTY');
    return output;
}
