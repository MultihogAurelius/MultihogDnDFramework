import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { getMultihogImageResolution } from '../../public/scripts/multihog/native-image-resolutions.js';
import { SECRET_KEYS } from '../secret-keys.js';
import { MultihogStateError } from './errors.js';
import { generatePollinationsImage, POLLINATIONS_IMAGE_MAX_BYTES } from './image-service.js';

const MAX_IMAGE_BYTES = POLLINATIONS_IMAGE_MAX_BYTES;
const DEFAULT_NATIVE_TIMEOUT_MS = 10 * 60 * 1000;
const PNG_PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PLACEHOLDER_VAE = 'Automatic';
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const FORMAT_TO_MIME = new Map([
    ['png', 'image/png'],
    ['jpg', 'image/jpeg'],
    ['jpeg', 'image/jpeg'],
    ['webp', 'image/webp'],
    ['gif', 'image/gif'],
]);

const SUPPORTED_NATIVE_SOURCES = new Set([
    'auto', 'vlad', 'sdcpp', 'drawthings', 'comfy',
    'togetherai', 'pollinations', 'stability', 'huggingface', 'chutes',
    'electronhub', 'nanogpt', 'bfl', 'falai', 'xai',
    'aimlapi', 'zai', 'workersai', 'novel', 'openai',
    'google', 'openrouter', 'horde',
]);

const SOURCE_SECRET_KEYS = Object.freeze({
    togetherai: SECRET_KEYS.TOGETHERAI,
    pollinations: SECRET_KEYS.POLLINATIONS,
    stability: SECRET_KEYS.STABILITY,
    huggingface: SECRET_KEYS.HUGGINGFACE,
    chutes: SECRET_KEYS.CHUTES,
    electronhub: SECRET_KEYS.ELECTRONHUB,
    nanogpt: SECRET_KEYS.NANOGPT,
    bfl: SECRET_KEYS.BFL,
    falai: SECRET_KEYS.FALAI,
    xai: SECRET_KEYS.XAI,
    aimlapi: SECRET_KEYS.AIMLAPI,
    zai: SECRET_KEYS.ZAI,
    workersai: SECRET_KEYS.WORKERS_AI,
    novel: SECRET_KEYS.NOVEL,
    openai: SECRET_KEYS.OPENAI,
    openrouter: SECRET_KEYS.OPENROUTER,
});

const NOVEL_SCHEDULERS = new Set(['native', 'karras', 'exponential', 'polyexponential']);

const SD_DEFAULTS = Object.freeze({
    source: '',
    scale: 7,
    steps: 20,
    scheduler: 'normal',
    width: 512,
    height: 512,
    prompt_prefix: '',
    negative_prompt: '',
    sampler: 'DDIM',
    model: '',
    vae: '',
    seed: -1,
    restore_faces: false,
    enable_hr: false,
    adetailer_face: false,
    horde_nsfw: false,
    horde_karras: true,
    horde_sanitize: true,
    auto_url: 'http://localhost:7860',
    auto_auth: '',
    sdcpp_url: 'http://127.0.0.1:1234',
    vlad_url: 'http://localhost:7860',
    vlad_auth: '',
    drawthings_url: 'http://localhost:7860',
    drawthings_auth: '',
    hr_upscaler: 'Latent',
    hr_scale: 1.0,
    denoising_strength: 0.7,
    hr_second_pass_steps: 0,
    clip_skip: 1,
    novel_anlas_guard: false,
    novel_sm: false,
    novel_sm_dyn: false,
    novel_decrisper: false,
    novel_variety_boost: false,
    openai_style: 'vivid',
    openai_quality: 'standard',
    openai_quality_gpt: 'auto',
    comfy_type: 'standard',
    comfy_url: 'http://127.0.0.1:8188',
    comfy_workflow: 'Default_Comfy_Workflow.json',
    comfy_runpod_url: '',
    pollinations_enhance: false,
    stability_style_preset: 'anime',
    bfl_upsampling: false,
    google_api: 'makersuite',
    google_enhance: false,
    huggingface_model_id: '',
    electronhub_quality: '',
    comfy_placeholders: [],
});

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value)));

function unconfigured(message) {
    return new MultihogStateError(message, 'IMAGE_SOURCE_UNCONFIGURED', 428);
}

function getRequiredNativeSecretKey(sd, oaiSettings) {
    if (sd.source === 'comfy' && sd.comfy_type === 'runpod_serverless') {
        return SECRET_KEYS.COMFY_RUNPOD;
    }
    if (sd.source === 'google') {
        if (sd.google_api === 'vertexai') {
            return oaiSettings.vertexai_auth_mode === 'full'
                ? SECRET_KEYS.VERTEXAI_SERVICE_ACCOUNT
                : SECRET_KEYS.VERTEXAI;
        }
        return SECRET_KEYS.MAKERSUITE;
    }
    return SOURCE_SECRET_KEYS[sd.source] || null;
}

function combinePrefixes(str1, str2, macro = '') {
    const process = value => String(value || '').trim().replace(/^,|,$/g, '').trim();
    const first = process(str1);
    const second = process(str2);
    if (!second) return first;
    if (!first) return second;
    const result = macro && first.includes(macro) ? first.replace(macro, second) : `${first}, ${second}`;
    return process(result);
}

function getClosestAspectRatio(width, height, source) {
    const tables = {
        stability: {
            '16:9': 16 / 9, '1:1': 1, '21:9': 21 / 9, '2:3': 2 / 3,
            '3:2': 3 / 2, '4:5': 4 / 5, '5:4': 5 / 4, '9:16': 9 / 16, '9:21': 9 / 21,
        },
        google: { '1:1': 1, '16:9': 16 / 9, '9:16': 9 / 16, '4:3': 4 / 3, '3:4': 3 / 4 },
        zai: { '1:1': 1, '16:9': 16 / 9, '9:16': 9 / 16 },
        xai: {
            '1:1': 1, '3:4': 3 / 4, '4:3': 4 / 3, '9:16': 9 / 16, '16:9': 16 / 9,
            '2:3': 2 / 3, '3:2': 3 / 2, '9:19.5': 9 / 19.5, '19.5:9': 19.5 / 9,
            '9:20': 9 / 20, '20:9': 20 / 9, '1:2': 1 / 2, '2:1': 2 / 1,
        },
    };
    const ratios = tables[source] || { '1:1': 1 };
    const ratio = (Number(width) || 512) / (Number(height) || 512);
    let best = Object.keys(ratios)[0];
    let minDiff = Math.abs(ratio - ratios[best]);
    for (const [key, value] of Object.entries(ratios)) {
        const diff = Math.abs(ratio - value);
        if (diff < minDiff) {
            minDiff = diff;
            best = key;
        }
    }
    return best;
}

function getClosestSizeFromList(width, height, sizes = []) {
    const targetWidth = Number(width);
    const targetHeight = Number(height);
    if (!Number.isFinite(targetWidth) || !Number.isFinite(targetHeight) || targetWidth <= 0 || targetHeight <= 0) {
        return null;
    }
    const targetAspect = targetWidth / targetHeight;
    const targetResolution = targetWidth * targetHeight;
    let best = { size: null, diff: Infinity };
    for (const size of sizes) {
        if (typeof size !== 'string') continue;
        const parts = size.split('x');
        if (parts.length !== 2) continue;
        const sizeWidth = Number(parts[0]);
        const sizeHeight = Number(parts[1]);
        if (!Number.isFinite(sizeWidth) || !Number.isFinite(sizeHeight) || sizeWidth <= 0 || sizeHeight <= 0) continue;
        const aspectDiff = Math.abs((sizeWidth / sizeHeight) - targetAspect) / targetAspect;
        const resolutionDiff = Math.abs(sizeWidth * sizeHeight - targetResolution) / targetResolution;
        const diff = aspectDiff + resolutionDiff;
        if (diff < best.diff) best = { size, diff };
    }
    return best.size;
}

function getNovelParams(sd) {
    let steps = Math.min(Number(sd.steps) || 20, 50);
    let width = Number(sd.width) || 512;
    let height = Number(sd.height) || 512;
    let sm = Boolean(sd.novel_sm);
    let sm_dyn = Boolean(sd.novel_sm_dyn);
    const scheduler = NOVEL_SCHEDULERS.has(sd.scheduler) ? sd.scheduler : 'karras';

    if (sd.sampler === 'ddim' || ['nai-diffusion-4-curated-preview', 'nai-diffusion-4-full'].includes(sd.model)) {
        sm = false;
        sm_dyn = false;
    }

    if (sd.novel_anlas_guard) {
        const MAX_STEPS = 28;
        const MAX_PIXELS = 1024 * 1024;
        if (width * height > MAX_PIXELS) {
            const ratio = Math.sqrt(MAX_PIXELS / (width * height));
            let newWidth = Math.round(width * ratio);
            let newHeight = Math.round(height * ratio);
            newWidth -= newWidth % 64;
            newHeight -= newHeight % 64;
            while (newWidth * newHeight > MAX_PIXELS) {
                if (newWidth > newHeight) newWidth -= 64;
                else newHeight -= 64;
            }
            width = Math.max(64, newWidth);
            height = Math.max(64, newHeight);
        }
        if (steps > MAX_STEPS) steps = MAX_STEPS;
    }
    return { steps, width, height, sm, sm_dyn, scheduler };
}

function sniffImageContentType(buffer, reportedFormat = '') {
    if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        return 'image/png';
    }
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return 'image/jpeg';
    }
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
        return 'image/webp';
    }
    if (buffer.length >= 4 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
        return 'image/gif';
    }
    const clean = String(reportedFormat || '').trim().toLowerCase().replace(/^\./, '');
    return FORMAT_TO_MIME.get(clean) || '';
}

function decodeBase64Image(rawData, reportedFormat = '') {
    let text = String(rawData || '').trim();
    let dataUrlMime = '';
    const dataUrlMatch = text.match(/^data:([^;]+);base64,(.+)$/s);
    if (dataUrlMatch) {
        dataUrlMime = dataUrlMatch[1].trim().toLowerCase();
        text = dataUrlMatch[2].trim();
    }
    if (!text) throw new Error('Image provider returned an empty image.');
    const content = Buffer.from(text, 'base64');
    if (!content.length) throw new Error('Image provider returned an empty image.');
    if (content.length > MAX_IMAGE_BYTES) throw new Error('Generated image exceeds the 16 MB limit.');
    const contentType = sniffImageContentType(content, reportedFormat) || dataUrlMime;
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
        throw new Error('Image provider returned an unsupported content type.');
    }
    return { content, contentType };
}

const ROUTER_LOADERS = Object.freeze({
    sd: () => import('../endpoints/stable-diffusion.js'),
    novelai: () => import('../endpoints/novelai.js'),
    openai: () => import('../endpoints/openai.js'),
    google: () => import('../endpoints/google.js'),
    openrouter: () => import('../endpoints/openrouter.js'),
    horde: () => import('../endpoints/horde.js'),
});
const loadedRouters = new Map();

async function loadNativeRouter(routerKey) {
    if (loadedRouters.has(routerKey)) return loadedRouters.get(routerKey);
    const loader = ROUTER_LOADERS[routerKey];
    if (!loader) throw new Error(`Unknown native image router: ${routerKey}`);
    const mod = await loader();
    loadedRouters.set(routerKey, mod.router);
    return mod.router;
}

/** Invoke a mounted SillyTavern Express router in-process without loopback HTTP. */
export async function invokeNativeRouterEndpoint({
    routerKey,
    path: routePath,
    body,
    directories,
    signal,
    timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
}) {
    const router = await loadNativeRouter(routerKey);
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const aborted = new Error('Image generation was stopped.');
            aborted.code = 'IMAGE_ABORTED';
            reject(aborted);
            return;
        }
        const socket = new EventEmitter();
        socket.remoteAddress = '127.0.0.1';
        const req = Object.assign(new EventEmitter(), {
            method: 'POST',
            url: routePath,
            originalUrl: routePath,
            baseUrl: '',
            path: routePath,
            headers: { 'content-type': 'application/json' },
            body,
            user: { directories },
            socket,
            get(name) { return this.headers[String(name || '').toLowerCase()]; },
            header(name) { return this.get(name); },
        });

        let statusCode = 200;
        let settled = false;
        const headers = new Map();
        let timer = null;
        const cleanup = () => {
            if (timer) { clearTimeout(timer); timer = null; }
            signal?.removeEventListener('abort', onAbort);
        };
        const finish = (payload) => {
            if (settled) return;
            settled = true;
            res.writableEnded = true;
            res.headersSent = true;
            cleanup();
            resolve({ ok: statusCode >= 200 && statusCode < 300, status: statusCode, body: payload, headers });
        };
        const abortWith = (message, code) => {
            socket.emit('close');
            req.emit('close');
            if (settled) return;
            settled = true;
            cleanup();
            const err = new Error(message);
            err.code = code;
            reject(err);
        };
        const onAbort = () => abortWith('Image generation was stopped.', 'IMAGE_ABORTED');
        signal?.addEventListener('abort', onAbort, { once: true });
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timer = setTimeout(() => abortWith('Image generation timed out.', 'IMAGE_TIMEOUT'), timeoutMs);
            timer.unref?.();
        }

        const res = {
            writableEnded: false,
            headersSent: false,
            locals: {},
            status(code) { statusCode = Number(code) || 500; return this; },
            set(name, value) { headers.set(String(name).toLowerCase(), value); return this; },
            setHeader(name, value) { return this.set(name, value); },
            header(name, value) { return this.set(name, value); },
            get(name) { return headers.get(String(name).toLowerCase()); },
            getHeader(name) { return this.get(name); },
            type(value) { return this.set('content-type', value); },
            contentType(value) { return this.type(value); },
            json(value) { finish(value); return this; },
            send(value) { finish(value); return this; },
            sendStatus(code) { statusCode = Number(code) || 500; finish(String(statusCode)); return this; },
            end(value) { finish(value ?? ''); return this; },
        };

        try {
            router.handle(req, res, (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error || new Error(`Native image endpoint not found: ${routePath}`));
            });
        } catch (error) {
            if (!settled) {
                settled = true;
                cleanup();
                reject(error);
            }
        }
    });
}

/** Read and validate SillyTavern's native Image Generation settings (and required secret) from SQLite. */
export function requireNativeImageConfig(repository, directories = null, readSecret = null) {
    const database = repository?.database;
    if (!database) throw unconfigured('Native Image Generation settings are unavailable.');
    const document = database.prepare("SELECT payload, checksum FROM documents WHERE document_type = 'native-settings' AND document_key = 'current'").get();
    if (document && hash(document.payload) !== document.checksum) {
        throw new MultihogStateError('Native configuration failed verification.', 'COMPONENT_CORRUPT', 503);
    }
    const native = document ? JSON.parse(document.payload) : {};
    const rawSd = native?.extension_settings?.sd;
    if (!rawSd || typeof rawSd !== 'object') {
        throw unconfigured('Configure SillyTavern\'s native Image Generation extension before using it as the Generator Source.');
    }
    const sd = { ...SD_DEFAULTS, ...rawSd };
    const source = String(sd.source || '').trim().toLowerCase();
    if (!source || !SUPPORTED_NATIVE_SOURCES.has(source)) {
        const extraHint = source === 'extras' ? ' The legacy Extras source is not supported for server image jobs.' : '';
        throw unconfigured(`Select a supported backend in SillyTavern's Image Generation extension settings.${extraHint}`);
    }
    if (source === 'auto' && !String(sd.auto_url || '').trim()) throw unconfigured('Set the SD WebUI URL in SillyTavern\'s Image Generation settings.');
    if (source === 'vlad' && !String(sd.vlad_url || '').trim()) throw unconfigured('Set the SD.Next URL in SillyTavern\'s Image Generation settings.');
    if (source === 'drawthings' && !String(sd.drawthings_url || '').trim()) throw unconfigured('Set the Draw Things URL in SillyTavern\'s Image Generation settings.');
    if (source === 'sdcpp' && !String(sd.sdcpp_url || '').trim()) throw unconfigured('Set the stable-diffusion.cpp URL in SillyTavern\'s Image Generation settings.');
    if (source === 'comfy') {
        const comfyType = sd.comfy_type || 'standard';
        if (comfyType === 'standard' && !String(sd.comfy_url || '').trim()) throw unconfigured('Set the ComfyUI URL in SillyTavern\'s Image Generation settings.');
        if (comfyType === 'runpod_serverless' && !String(sd.comfy_runpod_url || '').trim()) throw unconfigured('Set the ComfyUI RunPod URL in SillyTavern\'s Image Generation settings.');
        if (!['standard', 'runpod_serverless'].includes(comfyType)) throw unconfigured('Unsupported ComfyUI server type in Image Generation settings.');
        if (!String(sd.comfy_workflow || '').trim()) throw unconfigured('Select a ComfyUI workflow in SillyTavern\'s Image Generation settings.');
    }
    const oaiSettings = native?.oai_settings || {};
    if (source === 'workersai') {
        if (!String(oaiSettings.workers_ai_account_id || '').trim()) {
            throw unconfigured('Set the Cloudflare Workers AI Account ID in SillyTavern settings.');
        }
        if (!String(sd.model || '').trim()) {
            throw unconfigured('Select a Cloudflare Workers AI model in SillyTavern\'s Image Generation settings.');
        }
    }
    if (source === 'openrouter' && !String(sd.model || '').trim()) {
        throw unconfigured('Select an OpenRouter image model in SillyTavern\'s Image Generation settings.');
    }
    const model = String(sd.model || '');
    if ((source === 'openai' && /sora-2/i.test(model))
        || (source === 'google' && /^veo-/i.test(model))
        || (source === 'zai' && /(cogvideox|vidu)/i.test(model))) {
        throw unconfigured('Select an image model (not a video model) in SillyTavern\'s Image Generation settings.');
    }

    const normalizedSd = { ...sd, source };
    const requiredSecretKey = getRequiredNativeSecretKey(normalizedSd, oaiSettings);
    if (requiredSecretKey && typeof readSecret === 'function') {
        let secretValue;
        try {
            secretValue = String(readSecret(directories, requiredSecretKey) || '');
        } catch {
            throw Object.assign(new Error('The server secret authority is unavailable.'), {
                code: 'IMAGE_SECRET_UNAVAILABLE', status: 503,
            });
        }
        if (!secretValue) {
            const error = new Error('An API key is required for the selected native Image Generation provider.');
            error.code = 'IMAGE_SECRET_REQUIRED';
            error.status = 428;
            throw error;
        }
    }

    return { sd: normalizedSd, oaiSettings };
}

function sdServerAuthBody(sd) {
    if (sd.source === 'vlad') return { url: sd.vlad_url, auth: sd.vlad_auth };
    if (sd.source === 'auto') return { url: sd.auto_url, auth: sd.auto_auth };
    if (sd.source === 'drawthings') return { url: sd.drawthings_url, auth: sd.drawthings_auth };
    throw unconfigured('Invalid local SD source.');
}

async function generateComfyImage({ sd, prefixedPrompt, negativePrompt, directories, signal, invokeEndpoint }) {
    const isRunPod = sd.comfy_type === 'runpod_serverless';
    const workflowRes = await invokeEndpoint({
        routerKey: 'sd',
        path: '/comfy/workflow',
        body: { file_name: sd.comfy_workflow },
        directories,
        signal,
    });
    if (!workflowRes.ok || typeof workflowRes.body !== 'string') {
        throw new Error(`ComfyUI workflow request failed with HTTP ${workflowRes.status}.`);
    }
    // /api/sd/comfy/workflow double-encodes the file contents via response.send(JSON.stringify(data)).
    let workflow = workflowRes.body;
    try {
        const parsed = JSON.parse(workflow);
        if (typeof parsed === 'string') workflow = parsed;
    } catch { /* already raw workflow JSON */ }

    workflow = workflow.replaceAll('"%prompt%"', JSON.stringify(prefixedPrompt));
    workflow = workflow.replaceAll('"%negative_prompt%"', JSON.stringify(negativePrompt));
    const seed = sd.seed >= 0 ? sd.seed : Math.round(Math.random() * Number.MAX_SAFE_INTEGER);
    workflow = workflow.replaceAll('"%seed%"', JSON.stringify(seed));
    const denoise = sd.denoising_strength === undefined ? 1.0 : sd.denoising_strength;
    workflow = workflow.replaceAll('"%denoise%"', JSON.stringify(denoise));
    const clipSkip = Number.isNaN(Number(sd.clip_skip)) ? -1 : -Number(sd.clip_skip);
    workflow = workflow.replaceAll('"%clip_skip%"', JSON.stringify(clipSkip));

    const placeholders = isRunPod
        ? ['steps', 'scale', 'width', 'height']
        : ['model', 'vae', 'sampler', 'scheduler', 'steps', 'scale', 'width', 'height'];
    for (const ph of placeholders) {
        workflow = workflow.replaceAll(`"%${ph}%"`, JSON.stringify(sd[ph]));
    }
    for (const ph of (Array.isArray(sd.comfy_placeholders) ? sd.comfy_placeholders : [])) {
        if (ph && typeof ph.find === 'string') {
            workflow = workflow.replaceAll(`"%${ph.find}%"`, JSON.stringify(String(ph.replace ?? '')));
        }
    }
    workflow = workflow.replaceAll('"%user_avatar%"', JSON.stringify(PNG_PIXEL));
    workflow = workflow.replaceAll('"%char_avatar%"', JSON.stringify(PNG_PIXEL));

    const result = await invokeEndpoint({
        routerKey: 'sd',
        path: isRunPod ? '/comfyrunpod/generate' : '/comfy/generate',
        body: {
            url: isRunPod ? sd.comfy_runpod_url : sd.comfy_url,
            prompt: `{\n"prompt": ${workflow}\n}`,
        },
        directories,
        signal,
    });
    if (!result.ok) throw new Error(`Image provider returned HTTP ${result.status}.`);
    return { format: result.body?.format || 'png', data: result.body?.data };
}

/** Generate an image using SillyTavern's native Image Generation extension configuration on the server. */
export async function generateNativeExtensionImage({
    repository,
    directories,
    prompt,
    imageType,
    readSecret,
    fetchImpl = fetch,
    signal,
    timeoutMs = DEFAULT_NATIVE_TIMEOUT_MS,
    invokeEndpoint = invokeNativeRouterEndpoint,
}) {
    signal?.throwIfAborted();
    const text = String(prompt || '').trim();
    if (!text || text.length > 20_000) {
        const error = new TypeError('An image prompt of at most 20,000 characters is required.');
        error.status = 400;
        throw error;
    }

    const { sd, oaiSettings } = requireNativeImageConfig(repository, directories, readSecret);
    const resolution = getMultihogImageResolution(sd, imageType);
    if (resolution) [sd.width, sd.height] = resolution.split('x').map(Number);
    const prefixedPrompt = combinePrefixes(sd.prompt_prefix, text, '{prompt}');
    const negativePrompt = String(sd.negative_prompt || '').trim();
    const seed = sd.seed >= 0 ? sd.seed : undefined;
    const width = Number(sd.width) || 512;
    const height = Number(sd.height) || 512;
    const steps = Number(sd.steps) || 20;
    const scale = Number(sd.scale) || 7;

    if (sd.source === 'pollinations' && invokeEndpoint === invokeNativeRouterEndpoint) {
        return generatePollinationsImage({
            directories,
            prompt: prefixedPrompt,
            model: sd.model || 'flux',
            allowFallback: false,
            readSecret,
            fetchImpl,
            signal,
            providerOptions: {
                negativePrompt: negativePrompt || undefined,
                seed: seed ?? Math.floor(Math.random() * 10_000_000),
                width,
                height,
                enhance: Boolean(sd.pollinations_enhance),
            },
        });
    }

    let rawResult;
    const call = (routerKey, routePath, body) => invokeEndpoint({
        routerKey, path: routePath, body, directories, signal, timeoutMs,
    });

    switch (sd.source) {
        case 'auto':
        case 'vlad': {
            const isValidVae = sd.vae && !['N/A', PLACEHOLDER_VAE].includes(sd.vae);
            const payload = {
                ...sdServerAuthBody(sd),
                prompt: prefixedPrompt,
                negative_prompt: negativePrompt,
                sampler_name: sd.sampler,
                scheduler: sd.scheduler,
                steps,
                cfg_scale: scale,
                width,
                height,
                restore_faces: Boolean(sd.restore_faces),
                enable_hr: Boolean(sd.enable_hr),
                hr_upscaler: sd.hr_upscaler,
                hr_scale: sd.hr_scale,
                hr_additional_modules: [],
                denoising_strength: sd.denoising_strength,
                hr_second_pass_steps: sd.hr_second_pass_steps,
                seed,
                override_settings: {
                    CLIP_stop_at_last_layers: sd.clip_skip,
                    sd_vae: isValidVae ? sd.vae : undefined,
                    forge_additional_modules: isValidVae ? [sd.vae] : undefined,
                },
                override_settings_restore_afterwards: true,
                clip_skip: sd.clip_skip,
                save_images: true,
                send_images: true,
                do_not_save_grid: false,
                do_not_save_samples: false,
            };
            if (sd.adetailer_face) {
                payload.alwayson_scripts = {
                    ADetailer: { args: [true, true, { ad_model: 'face_yolov8n.pt' }] },
                };
            }
            const res = await call('sd', '/generate', payload);
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'png', data: res.body?.images?.[0] };
            break;
        }
        case 'sdcpp': {
            const payload = {
                url: sd.sdcpp_url,
                model: sd.model || undefined,
                prompt: prefixedPrompt,
                negative_prompt: negativePrompt,
                steps,
                cfg_scale: scale,
                width,
                height,
                batch_size: 1,
                seed,
            };
            if (sd.sampler && sd.sampler !== 'N/A') payload.sampler_name = sd.sampler;
            if (sd.scheduler && sd.scheduler !== 'N/A') payload.scheduler = sd.scheduler;
            if (Number.isFinite(Number(sd.clip_skip))) payload.clip_skip = Number(sd.clip_skip);
            const res = await call('sd', '/sdcpp/generate', payload);
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'png', data: res.body?.images?.[0] };
            break;
        }
        case 'drawthings': {
            const res = await call('sd', '/drawthings/generate', {
                ...sdServerAuthBody(sd),
                prompt: prefixedPrompt,
                negative_prompt: negativePrompt,
                sampler_name: sd.sampler,
                steps,
                cfg_scale: scale,
                width,
                height,
                restore_faces: Boolean(sd.restore_faces),
                enable_hr: Boolean(sd.enable_hr),
                denoising_strength: sd.denoising_strength,
                clip_skip: sd.clip_skip,
                upscaler_scale: sd.hr_scale,
                seed,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'png', data: res.body?.images?.[0] };
            break;
        }
        case 'comfy':
            rawResult = await generateComfyImage({
                sd, prefixedPrompt, negativePrompt, directories, signal, invokeEndpoint: opts => invokeEndpoint({ ...opts, timeoutMs }),
            });
            break;
        case 'togetherai': {
            const res = await call('sd', '/together/generate', {
                prompt: prefixedPrompt, negative_prompt: negativePrompt,
                model: sd.model, steps, width, height, seed,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: res.body?.format || 'png', data: res.body?.data };
            break;
        }
        case 'pollinations': {
            const res = await call('sd', '/pollinations/generate', {
                prompt: prefixedPrompt, negative_prompt: negativePrompt,
                model: sd.model, width, height, enhance: Boolean(sd.pollinations_enhance), seed,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: res.body?.format || 'jpg', data: res.body?.image };
            break;
        }
        case 'stability': {
            const res = await call('sd', '/stability/generate', {
                model: sd.model,
                payload: {
                    prompt: prefixedPrompt.slice(0, 10_000),
                    negative_prompt: negativePrompt.slice(0, 10_000),
                    aspect_ratio: getClosestAspectRatio(width, height, 'stability'),
                    seed,
                    style_preset: sd.stability_style_preset,
                    output_format: 'png',
                },
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'png', data: typeof res.body === 'string' ? res.body : res.body?.data };
            break;
        }
        case 'huggingface': {
            const res = await call('sd', '/huggingface/generate', {
                model: sd.huggingface_model_id || sd.model,
                prompt: prefixedPrompt,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'chutes': {
            const res = await call('sd', '/chutes/generate', {
                model: sd.model, prompt: prefixedPrompt, negative_prompt: negativePrompt,
                width, height, steps, guidance_scale: scale,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'electronhub': {
            let size = null;
            const sizesRes = await call('sd', '/electronhub/sizes', { model: sd.model });
            if (sizesRes.ok && Array.isArray(sizesRes.body?.sizes)) {
                size = getClosestSizeFromList(width, height, sizesRes.body.sizes);
            }
            const res = await call('sd', '/electronhub/generate', {
                model: sd.model,
                prompt: prefixedPrompt,
                size,
                quality: String(sd.electronhub_quality || '').trim() || undefined,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'nanogpt': {
            const res = await call('sd', '/nanogpt/generate', {
                model: sd.model, prompt: prefixedPrompt, negative_prompt: negativePrompt,
                num_steps: Math.trunc(steps), scale: Number(scale),
                width: Math.trunc(width), height: Math.trunc(height),
                resolution: `${width}x${height}`, showExplicitContent: true, nImages: 1,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'bfl': {
            const res = await call('sd', '/bfl/generate', {
                prompt: prefixedPrompt, model: sd.model,
                steps: clamp(steps, 1, 50), guidance: clamp(scale, 1.5, 5),
                width: clamp(width, 256, 1440), height: clamp(height, 256, 1440),
                prompt_upsampling: Boolean(sd.bfl_upsampling), seed,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'falai': {
            const res = await call('sd', '/falai/generate', {
                prompt: prefixedPrompt, negative_prompt: negativePrompt, model: sd.model,
                steps: clamp(steps, 1, 50), guidance: clamp(scale, 1.5, 5),
                width: clamp(width, 256, 1440), height: clamp(height, 256, 1440), seed,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'xai': {
            let aspect_ratio;
            let resolution;
            if (/grok-imagine/i.test(sd.model || '')) {
                aspect_ratio = getClosestAspectRatio(width, height, 'xai');
                resolution = (width * height) > (1296 * 864) ? '2k' : '1k';
            }
            const res = await call('sd', '/xai/generate', {
                prompt: prefixedPrompt, model: sd.model, aspect_ratio, resolution,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: res.body?.format || 'jpg', data: res.body?.image };
            break;
        }
        case 'aimlapi': {
            const model = String(sd.model || '').toLowerCase();
            const isSdLike = model.startsWith('flux/') || model.startsWith('stable') || model === 'recraft-v3' || model === 'triposr';
            const body = { prompt: prefixedPrompt, model };
            if (isSdLike) {
                body.steps = clamp(steps, 1, 50);
                body.guidance = clamp(scale, 1.5, 5);
                body.width = clamp(width, 256, 1440);
                body.height = clamp(height, 256, 1440);
                if (seed !== undefined) body.seed = seed;
            } else {
                body.n = 1;
                body.size = `${width}x${height}`;
                body.quality = sd.openai_quality;
                body.style = sd.openai_style;
            }
            const res = await call('sd', '/aimlapi/generate-image', body);
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: res.body?.format || 'png', data: res.body?.data };
            break;
        }
        case 'zai': {
            const isGlmImage = /glm-image/i.test(sd.model || '');
            const multiple = isGlmImage ? 32 : 16;
            let zWidth = clamp(Math.round(width / multiple) * multiple, 512, 2048);
            let zHeight = clamp(Math.round(height / multiple) * multiple, 512, 2048);
            if (!isGlmImage) {
                while ((zWidth * zHeight) > (2 ** 21)) {
                    if (zWidth >= zHeight) zWidth -= multiple;
                    else zHeight -= multiple;
                }
            }
            const res = await call('sd', '/zai/generate', {
                prompt: prefixedPrompt, model: sd.model, quality: sd.openai_quality, size: `${zWidth}x${zHeight}`,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: res.body?.format || 'png', data: res.body?.image };
            break;
        }
        case 'workersai': {
            const res = await call('sd', '/workersai/generate', {
                prompt: prefixedPrompt, negative_prompt: negativePrompt, model: sd.model,
                width, height, steps, scale, seed, account_id: oaiSettings.workers_ai_account_id,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: res.body?.format || 'png', data: res.body?.image };
            break;
        }
        case 'novel': {
            const params = getNovelParams(sd);
            const res = await call('novelai', '/generate-image', {
                prompt: prefixedPrompt, model: sd.model, sampler: sd.sampler, scheduler: params.scheduler,
                steps: params.steps, scale, width: params.width, height: params.height,
                negative_prompt: negativePrompt, upscale_ratio: sd.hr_scale,
                decrisper: Boolean(sd.novel_decrisper), variety_boost: Boolean(sd.novel_variety_boost),
                sm: params.sm, sm_dyn: params.sm_dyn, seed,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'png', data: typeof res.body === 'string' ? res.body : res.body?.data };
            break;
        }
        case 'openai': {
            const model = String(sd.model || '');
            const isDalle2 = /dall-e-2/.test(model);
            const isDalle3 = /dall-e-3/.test(model);
            const isGptImg = /gpt-image-(1|2|latest)/.test(model);
            let oaiPrompt = prefixedPrompt;
            if (isDalle2 && oaiPrompt.length > 1000) oaiPrompt = oaiPrompt.slice(0, 1000);
            if (isDalle3 && oaiPrompt.length > 4000) oaiPrompt = oaiPrompt.slice(0, 4000);
            if (isGptImg && oaiPrompt.length > 32000) oaiPrompt = oaiPrompt.slice(0, 32000);
            let oaiWidth = 1024;
            let oaiHeight = 1024;
            const aspect = width / height;
            if (isDalle3 && aspect < 1) oaiHeight = 1792;
            if (isDalle3 && aspect > 1) oaiWidth = 1792;
            if (isGptImg && aspect < 1) oaiHeight = 1536;
            if (isGptImg && aspect > 1) oaiWidth = 1536;
            if (isDalle2 && width <= 512 && height <= 512) { oaiWidth = 512; oaiHeight = 512; }
            const res = await call('openai', '/generate-image', {
                prompt: oaiPrompt, model, size: `${oaiWidth}x${oaiHeight}`, n: 1,
                quality: isDalle3 ? sd.openai_quality : (isGptImg ? sd.openai_quality_gpt : undefined),
                style: isDalle3 ? sd.openai_style : undefined,
                response_format: (isDalle2 || isDalle3) ? 'b64_json' : undefined,
                moderation: isGptImg ? 'low' : undefined,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'png', data: res.body?.data?.[0]?.b64_json };
            break;
        }
        case 'google': {
            const res = await call('google', '/generate-image', {
                prompt: prefixedPrompt,
                aspect_ratio: getClosestAspectRatio(width, height, 'google'),
                negative_prompt: negativePrompt,
                model: sd.model,
                enhance: Boolean(sd.google_enhance),
                api: sd.google_api || 'makersuite',
                seed,
                vertexai_auth_mode: oaiSettings.vertexai_auth_mode,
                vertexai_region: oaiSettings.vertexai_region,
                vertexai_express_project_id: oaiSettings.vertexai_express_project_id,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'openrouter': {
            const res = await call('openrouter', '/image/generate', {
                model: sd.model,
                prompt: prefixedPrompt,
                aspect_ratio: getClosestAspectRatio(width, height, 'stability'),
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'jpg', data: res.body?.image };
            break;
        }
        case 'horde': {
            const res = await call('horde', '/generate-image', {
                prompt: prefixedPrompt, sampler: sd.sampler, steps, scale, width, height,
                negative_prompt: negativePrompt, model: sd.model, nsfw: Boolean(sd.horde_nsfw),
                karras: Boolean(sd.horde_karras), restore_faces: Boolean(sd.restore_faces),
                enable_hr: Boolean(sd.enable_hr), sanitize: Boolean(sd.horde_sanitize),
                clip_skip: sd.clip_skip, seed,
            });
            if (!res.ok) throw new Error(`Image provider returned HTTP ${res.status}.`);
            rawResult = { format: 'webp', data: typeof res.body === 'string' ? res.body : res.body?.data };
            break;
        }
        default:
            throw unconfigured('Select a supported backend in SillyTavern\'s Image Generation extension settings.');
    }

    signal?.throwIfAborted();
    const { content, contentType } = decodeBase64Image(rawResult?.data, rawResult?.format);
    const modelLabel = String(sd.model || sd.huggingface_model_id || `native:${sd.source}`).trim();
    return { content, contentType, model: modelLabel };
}
