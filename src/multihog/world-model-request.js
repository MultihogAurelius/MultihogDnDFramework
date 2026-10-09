import { MultihogStateError } from './errors.js';
import { redactSecrets } from './provider-dispatch.js';

/** Bounded, provider-normalized world prose. Partial output never reaches a lore mutation. */
export async function requestWorldText({ provider, job, run, profile, secrets, messages,
    purpose = job.kind, errorPrefix = 'WORLD_PROGRESSION' }) {
    if (messages.reduce((bytes, message) => bytes + Buffer.byteLength(message.content, 'utf8'), 0) > 8 * 1024 * 1024) {
        throw new MultihogStateError('World context exceeds the request limit. Reduce the selected report count or lookback.',
            `${errorPrefix}_CONTEXT_TOO_LARGE`, 413);
    }
    let text = '', bytes = 0, completed = false;
    try {
        for await (const event of provider.dispatch({ purpose, runId: run.id, jobId: job.id, secrets, messages,
            profile: { ...profile, config: { ...profile.config, stream: false } } })) {
            if (event.type === 'delta' && event.text) {
                bytes += Buffer.byteLength(event.text, 'utf8');
                if (bytes > 2 * 1024 * 1024) throw new MultihogStateError('World output exceeds the response limit.', `${errorPrefix}_RESPONSE_TOO_LARGE`, 502);
                text += event.text;
            }
            if (event.type === 'done' && ['length', 'max_tokens', 'content_filter'].includes(event.finishReason)) {
                throw new MultihogStateError('World output did not complete.', `${errorPrefix}_INCOMPLETE`, 502);
            }
            if (event.type === 'done') completed = true;
        }
    } catch (error) {
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || `${errorPrefix}_FAILED`,
            error.status || 502, redactSecrets(error.details, secrets));
    }
    if (!completed) throw new MultihogStateError('World output ended without provider completion.', `${errorPrefix}_INCOMPLETE`, 502);
    if (!text.trim()) throw new MultihogStateError('World output is empty.', `${errorPrefix}_EMPTY`, 502);
    if (/\[\/?(?:CORE|MAP)\]/i.test(text)) throw new MultihogStateError(
        'World prose cannot introduce protected identity or map data.', `${errorPrefix}_INVALID_REPORT`, 502);
    return text.trim();
}
