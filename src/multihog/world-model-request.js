import { MultihogStateError } from './errors.js';
import { redactSecrets } from './provider-dispatch.js';
import { collectModelText } from './model-text.js';

/** Bounded, provider-normalized world prose. Partial output never reaches a lore mutation. */
export async function requestWorldText({ provider, job, run, profile, secrets, messages,
    purpose = job.kind, errorPrefix = 'WORLD_PROGRESSION' }) {
    let text;
    try {
        text = await collectModelText(provider, { purpose, runId: run.id, jobId: job.id, secrets, messages,
            profile: { ...profile, config: { ...profile.config, stream: false } } }, { errorPrefix });
    } catch (error) {
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || `${errorPrefix}_FAILED`,
            error.status || 502, redactSecrets(error.details, secrets));
    }
    if (/\[\/?(?:CORE|MAP)\]/i.test(text)) throw new MultihogStateError(
        'World prose cannot introduce protected identity or map data.', `${errorPrefix}_INVALID_REPORT`, 502);
    return text.trim();
}
