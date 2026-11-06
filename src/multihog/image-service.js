import { SECRET_KEYS } from '../secret-keys.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const SAFE_IMAGE_FAILURES = new Set([
    'Image provider returned an unsupported content type.',
    'Image provider returned an empty image.',
    'Generated image exceeds the 16 MB limit.',
]);

function safeImageFailure(error) {
    const message = String(error?.message || '');
    if (SAFE_IMAGE_FAILURES.has(message)) return message;
    if (/^Image provider returned HTTP [1-5]\d\d\.$/.test(message)) return message;
    return 'Image provider request failed; details withheld.';
}

function cleanModel(value) {
    const model = String(value || 'flux').trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(model)) {
        const error = new TypeError('Invalid image model.');
        error.status = 400;
        throw error;
    }
    return model;
}

function modelOrder(requested, allowFallback) {
    if (!allowFallback) return [requested];
    return [...new Set([requested, 'flux', 'turbo'])];
}

function addProviderOptions(url, options = {}) {
    if (options.negativePrompt != null) url.searchParams.set('negative_prompt', String(options.negativePrompt).slice(0, 20_000));
    for (const [name, value] of [['seed', options.seed], ['width', options.width], ['height', options.height]]) {
        if (value == null || value === '') continue;
        const numeric = Math.trunc(Number(value));
        if (Number.isFinite(numeric)) url.searchParams.set(name, String(numeric));
    }
    if (options.enhance) url.searchParams.set('enhance', 'true');
}

async function requestImage({ prompt, model, apiKey, fetchImpl, signal, timeoutMs, providerOptions }) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    try {
        signal?.throwIfAborted();
        const url = new URL(`https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}`);
        url.searchParams.set('model', model);
        addProviderOptions(url, providerOptions);
        const response = await fetchImpl(url, {
            signal: controller.signal,
            headers: { Authorization: `Bearer ${apiKey}` },
        });
        if (!response.ok) throw new Error(`Image provider returned HTTP ${response.status}.`);
        const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_IMAGE_TYPES.has(contentType)) throw new Error('Image provider returned an unsupported content type.');
        if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) throw new Error('Generated image exceeds the 16 MB limit.');
        const chunks = [];
        let bytes = 0;
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Image provider returned an empty image.');
        try {
            while (true) {
                signal?.throwIfAborted();
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.length;
                if (bytes > MAX_IMAGE_BYTES) throw new Error('Generated image exceeds the 16 MB limit.');
                chunks.push(value);
            }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        const content = Buffer.concat(chunks, bytes);
        if (!content.length) throw new Error('Image provider returned an empty image.');
        if (content.length > MAX_IMAGE_BYTES) throw new Error('Generated image exceeds the 16 MB limit.');
        return { content, contentType, model };
    } catch (error) {
        if (controller.signal.aborted) {
            const aborted = new Error(signal?.aborted ? 'Image generation was stopped.' : 'Image generation timed out.');
            aborted.code = signal?.aborted ? 'IMAGE_ABORTED' : 'IMAGE_TIMEOUT';
            throw aborted;
        }
        throw error;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}

export function requirePollinationsImageKey(directories, readSecret) {
    if (typeof readSecret !== 'function') throw new Error('The server secret authority is unavailable.');
    let apiKey;
    try {
        apiKey = String(readSecret(directories, SECRET_KEYS.POLLINATIONS) || '');
    } catch {
        throw Object.assign(new Error('The server secret authority is unavailable.'), {
            code: 'IMAGE_SECRET_UNAVAILABLE', status: 503,
        });
    }
    if (!apiKey) {
        const error = new Error('A Pollinations API key is required.');
        error.code = 'IMAGE_SECRET_REQUIRED';
        error.status = 428;
        throw error;
    }
    return apiKey;
}

/** Generate a Pollinations image without exposing its credential or authenticated URL. */
export async function generatePollinationsImage({
    directories,
    prompt,
    model = 'flux',
    allowFallback = true,
    readSecret,
    fetchImpl = fetch,
    signal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    providerOptions = {},
}) {
    signal?.throwIfAborted();
    const text = String(prompt || '').trim();
    if (!text || text.length > 20_000) {
        const error = new TypeError('An image prompt of at most 20,000 characters is required.');
        error.status = 400;
        throw error;
    }
    const apiKey = requirePollinationsImageKey(directories, readSecret);

    const failures = [];
    for (const candidate of modelOrder(cleanModel(model), allowFallback !== false)) {
        try {
            return await requestImage({
                prompt: text, model: candidate, apiKey, fetchImpl, signal, timeoutMs, providerOptions,
            });
        } catch (error) {
            if (error?.code === 'IMAGE_ABORTED' || error?.code === 'IMAGE_TIMEOUT') throw error;
            failures.push({ model: candidate, message: safeImageFailure(error) });
        }
    }
    const error = new Error('All image provider model attempts failed.');
    error.code = 'IMAGE_GENERATION_FAILED';
    error.status = 502;
    error.details = failures;
    throw error;
}

export const POLLINATIONS_IMAGE_MAX_BYTES = MAX_IMAGE_BYTES;
