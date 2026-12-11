import { flushNativeSettingsSource } from '../native-settings-source.js';
import { csrfFetch } from './csrf-request.js';

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

async function request(url, { method = 'GET', body, headers = {}, fetchImpl = globalThis.fetch } = {}) {
    const response = await csrfFetch(url, { method, headers, fetchImpl, cache: 'no-store',
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(result.error || `Image request failed with HTTP ${response.status}.`);
        Object.assign(error, { code: result.code, status: response.status, details: result.details });
        throw error;
    }
    return result;
}

function wait(ms, signal) {
    return new Promise((resolve, reject) => {
        const finish = () => { signal?.removeEventListener('abort', abort); resolve(); };
        const timer = setTimeout(finish, ms);
        const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort);
            reject(new DOMException('Image generation was stopped.', 'AbortError')); };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
    });
}

export function getImageJob(jobId, options = {}) {
    return request(`/api/multihog/images/jobs/${encodeURIComponent(jobId)}`, options);
}

export function listImageJobs(chatId, options = {}) {
    return request('/api/multihog/images/list', { ...options, method: 'POST', body: { chatId } });
}

export function controlImageJob(job, action, options = {}) {
    if (!['retry', 'abort'].includes(action)) throw new Error('Invalid image job action.');
    return request(`/api/multihog/images/jobs/${encodeURIComponent(job.id)}/${action}`, { ...options,
        method: 'POST', body: { expectedRevision: job.revision, mutationId: options.mutationId || crypto.randomUUID() } });
}

export async function triggerCurrentSceneArt({ chatId, expectedChatRevision, source = 'pollinations',
    mutationId = crypto.randomUUID(), headers = {}, fetchImpl = globalThis.fetch,
    flushNative = flushNativeSettingsSource } = {}) {
    if (source === 'native') await flushNative();
    return request('/api/multihog/images/scene/trigger', { method: 'POST', headers, fetchImpl,
        body: { chatId, expectedChatRevision, mutationId } });
}

/** Inputs are captured by the caller; this service never resolves a live/visible chat. */
export async function runImageGeneration({ prompt, source = 'pollinations', model = 'flux', allowFallback = true,
    chatId = null, expectedChatRevision = null, expectedVisualRevision = null, target = null, imageType,
    mutationId = crypto.randomUUID(), signal, pollIntervalMs = 500, headers = {}, fetchImpl = globalThis.fetch,
    flushNative = flushNativeSettingsSource, onQueued = () => {} } = {}) {
    signal?.throwIfAborted();
    if (target && (Object.keys(target).some(key => !['subjectId', 'subjectChecksum'].includes(key))
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(target.subjectId || '')
        || !/^[a-f0-9]{64}$/.test(target.subjectChecksum || ''))) {
        throw Object.assign(new Error('Campaign image targets require an inspected immutable subject.'), { code: 'IMMUTABLE_IMAGE_TARGET_REQUIRED' });
    }
    if (source === 'native') {
        await flushNative();
        signal?.throwIfAborted();
    }
    // Do not abort this short POST on navigation: losing its response must not strand an unknown job.
    const started = await request('/api/multihog/images/start', { method: 'POST', headers, fetchImpl,
        body: { prompt, source, model, allowFallback, chatId, expectedChatRevision, expectedVisualRevision, target, mutationId,
            ...(source === 'native' && !target ? { imageType } : {}) } });
    onQueued(started);
    let job;
    let abortConflicts = 0;
    while (true) {
        job = await getImageJob(started.jobId, { headers, fetchImpl });
        if (signal?.aborted) {
            if (!TERMINAL.has(job.status)) {
                try { await controlImageJob(job, 'abort', { headers, fetchImpl }); }
                catch (error) {
                    if (error.code === 'REVISION_CONFLICT' && abortConflicts++ < 3) continue;
                    throw error;
                }
            }
            throw new DOMException('Image generation was stopped.', 'AbortError');
        }
        if (TERMINAL.has(job.status)) break;
        // On cancellation get the newest revision before asking the server to abort.
        try { await wait(Math.max(100, pollIntervalMs), signal); } catch (error) {
            if (!signal?.aborted) throw error;
        }
    }
    if (job.status === 'cancelled') throw new DOMException('Image generation was stopped.', 'AbortError');
    if (job.status !== 'succeeded') {
        const error = new Error(job.error?.message || 'Image generation failed.');
        Object.assign(error, { code: job.error?.code || 'IMAGE_GENERATION_FAILED', jobId: job.id, job });
        throw error;
    }
    return job;
}
