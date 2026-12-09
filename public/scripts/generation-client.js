import { getChatIdentity, getChatViewSignal, setLoadedChatIdentity } from './chat-state-client.js';
import { listGenerationProfiles } from './multihog/generation-profile-client.js';
import { isCombatMemoActive } from './multihog/combat-state.js';
import { readCompletionModel, supportsCompletionLogprobs } from './multihog/completion-model.js';
import { flushNativeSettingsSource } from './native-settings-source.js';

const TERMINAL_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);
const EVENT_TYPES = Object.freeze([
    'generation:queued',
    'generation:streaming',
    'generation:snapshot',
    'generation:finalized',
    'generation:failed',
    'generation:error',
    'generation:awaiting-client-tool',
    'turn:barrier-satisfied',
]);
const ST_CONNECTION_PROFILE_ID = 'st-connection';
const CONNECTION_PROVIDERS = Object.freeze({
    openai: { provider: 'openai', secretKey: 'api_key_openai' },
    openrouter: { provider: 'openrouter', secretKey: 'api_key_openrouter' },
    groq: { provider: 'groq', secretKey: 'api_key_groq' },
    deepseek: { provider: 'deepseek', secretKey: 'api_key_deepseek' },
    mistralai: { provider: 'mistralai', secretKey: 'api_key_mistralai' },
    fireworks: { provider: 'fireworks', secretKey: 'api_key_fireworks' },
    xai: { provider: 'xai', secretKey: 'api_key_xai' },
    moonshot: { provider: 'moonshot', secretKey: 'api_key_moonshot' },
    aimlapi: { provider: 'aimlapi', secretKey: 'api_key_aimlapi' },
    electronhub: { provider: 'electronhub', secretKey: 'api_key_electronhub' },
    nanogpt: { provider: 'nanogpt', secretKey: 'api_key_nanogpt' },
    chutes: { provider: 'chutes', secretKey: 'api_key_chutes' },
    pollinations: { provider: 'pollinations', secretKey: 'api_key_pollinations' },
    siliconflow: { provider: 'siliconflow', secretKey: 'api_key_siliconflow' },
    custom: { provider: 'custom', secretKey: 'api_key_custom' },
});
export const AGENT_CONNECTION_BINDINGS = Object.freeze({
    'state-tracker': ['connectionSource', 'connectionProfileId', 'completionPresetId'],
    'lorebook-agent': ['routerConnectionSource', 'routerConnectionProfileId', 'routerCompletionPresetId'],
    'map-architect': ['mapArchitectConnectionSource', 'mapArchitectConnectionProfileId', 'mapArchitectCompletionPresetId'],
    'map-updater': ['mapRuntimeConnectionSource', 'mapRuntimeConnectionProfileId', 'mapRuntimeCompletionPresetId'],
    'map-evolution': ['mapEvolutionConnectionSource', 'mapEvolutionConnectionProfileId', 'mapEvolutionCompletionPresetId'],
    'world-progression': ['worldConnectionSource', 'worldConnectionProfileId', 'worldCompletionPresetId'],
});

export function isTerminalGenerationStatus(status) {
    return TERMINAL_STATUSES.has(String(status || ''));
}

/** The Narrator reply is durable once a variant is selected; post-turn jobs may still be running. */
export function isNarratorCommitted(run) {
    return run?.mode !== 'manual' && Boolean(run?.selectedVariantId)
        && !['failed', 'aborted'].includes(String(run?.status || ''));
}

export function canStartServerGeneration(identity = getChatIdentity()) {
    return identity.state === 'loaded' && Boolean(identity.chatId) && Boolean(identity.loadToken)
        && Number(identity.revision) >= 1;
}

async function readJson(response) {
    return response.json().catch(() => ({}));
}

function requestError(result, status, fallback) {
    const error = new Error(result.error || fallback);
    error.code = result.code;
    error.status = status;
    error.details = result.details;
    return error;
}

async function postJson(url, body, { headers = {}, fetchImpl = globalThis.fetch } = {}) {
    const response = await fetchImpl(url, {
        method: 'POST',
        cache: 'no-cache',
        headers,
        body: JSON.stringify(body ?? {}),
    });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, `Request failed with HTTP ${response.status}.`);
    return result;
}

async function getJson(url, { headers = {}, fetchImpl = globalThis.fetch, signal } = {}) {
    const response = await fetchImpl(url, {
        method: 'GET',
        cache: 'no-store',
        headers,
        signal,
    });
    // A 304 has no body: a caching proxy or an ETag-aware server can send one even though the
    // caller asked not to cache. Treat it as "nothing new" instead of an error so polling loops
    // do not spin forever mistaking every revalidation for a failed request.
    if (response.status === 304) return null;
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, `Request failed with HTTP ${response.status}.`);
    return result;
}

function wait(ms, signal) {
    if (signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, ms);
        signal?.addEventListener('abort', done, { once: true });
    });
}

function barrierFailure(status) {
    const error = new Error('Required post-turn work failed.');
    error.code = 'TURN_BARRIER_FAILED';
    error.status = 409;
    error.details = { jobs: status?.failed || [] };
    return error;
}

function assertBarrierTarget(body, signal) {
    const identity = getChatIdentity();
    if (signal?.aborted || identity.state !== 'loaded' || identity.chatId !== body.chatId
        || identity.revision !== body.expectedRevision || identity.loadToken !== body.loadToken) {
        const error = new Error('The chat changed while waiting for required post-turn work.');
        error.code = 'CHAT_CHANGED';
        throw error;
    }
}

async function recoverQueuedGeneration(error, body, {
    headers,
    fetchImpl,
    barrierPollIntervalMs = 500,
    signal,
    queueUrl = '/api/generation/start',
}) {
    if (error.code !== 'TURN_BARRIER_PENDING') throw error;
    const statusUrl = `/api/multihog/jobs/status?chatId=${encodeURIComponent(body.chatId)}`;
    while (true) {
        await wait(Math.max(0, Number(barrierPollIntervalMs) || 0), signal);
        assertBarrierTarget(body, signal);
        const status = await getJson(statusUrl, { headers, fetchImpl });
        if (status?.failed?.length) throw barrierFailure(status);
        if (!status?.generationReady) continue;
        assertBarrierTarget(body, signal);
        try {
            // Reuse the original mutation ID. The rejected transaction never
            // wrote a receipt, and an uncertain retry must remain idempotent.
            return await postJson(queueUrl, body, { headers, fetchImpl });
        } catch (retryError) {
            if (retryError.code !== 'TURN_BARRIER_PENDING') throw retryError;
        }
    }
}

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** Snapshot an OpenAI-compatible SillyTavern connection as a secret-ref profile. */
export function buildGenerationProfileDraft(connection = {}) {
    const mainApi = connection.mainApi ?? connection.main_api;
    if (mainApi && mainApi !== 'openai') return null;
    const settings = asObject(connection.chatCompletionSettings || connection.oai_settings);
    const source = String(connection.chatCompletionSource || settings.chat_completion_source || '').trim().toLowerCase();
    const mapping = CONNECTION_PROVIDERS[source];
    if (!mapping) return null;
    const model = String(connection.model || readCompletionModel({ ...settings, chat_completion_source: source }) || '').trim();
    if (!model) return null;
    const endpoint = String(connection.endpoint || settings.custom_url || '').trim();
    if (mapping.provider === 'custom' && !endpoint) return null;
    const config = { model, stream: true };
    if (settings.media_inlining === true) {
        if (connection.mediaCapabilities?.image !== false) config.inlineImages = true;
        if (connection.mediaCapabilities?.audio === true) config.inlineAudio = true;
        if (connection.mediaCapabilities?.video === true && mapping.provider === 'openrouter') config.inlineVideo = true;
    }
    if (connection.power_user?.request_token_probabilities === true && supportsCompletionLogprobs(mapping.provider, model)) {
        config.tokenProbabilities = true;
    }
    if (mapping.provider === 'custom') {
        try {
            const url = new URL(endpoint);
            const pathname = url.pathname.replace(/\/+$/, '');
            // Native Custom settings specify an API base. Explicit profile endpoints are already complete.
            if (!connection.endpoint && !pathname.endsWith('/chat/completions')) {
                url.pathname = pathname + '/chat/completions';
            }
            config.endpoint = url.toString();
        } catch {
            return null;
        }
    }
    if (source === 'siliconflow' && settings.siliconflow_endpoint === 'cn') {
        config.endpoint = 'https://api.siliconflow.cn/v1/chat/completions';
    }
    const temperature = connection.temperature ?? settings.temp_openai;
    const maxTokens = connection.max_tokens ?? settings.openai_max_tokens;
    if (temperature != null && Number.isFinite(Number(temperature))) config.temperature = Number(temperature);
    if (maxTokens != null && Number.isFinite(Number(maxTokens))) config.max_tokens = Number(maxTokens);
    const samplerFields = {
        presence_penalty: 'pres_pen_openai',
        frequency_penalty: 'freq_pen_openai',
        top_p: 'top_p_openai',
        top_k: 'top_k_openai',
        min_p: 'min_p_openai',
        top_a: 'top_a_openai',
        repetition_penalty: 'repetition_penalty_openai',
        seed: 'seed',
    };
    for (const [target, sourceKey] of Object.entries(samplerFields)) {
        const value = settings[sourceKey];
        if (value != null && Number.isFinite(Number(value))) config[target] = Number(value);
    }
    const effort = normalizeServerReasoningEffort(settings.reasoning_effort);
    if (effort) config.reasoning = { effort, exclude: settings.show_thoughts !== true };
    if (source === 'openrouter') {
        const routing = {};
        if (Array.isArray(settings.openrouter_providers) && settings.openrouter_providers.length) {
            routing.order = settings.openrouter_providers.slice();
        }
        if (settings.openrouter_allow_fallbacks != null) routing.allow_fallbacks = Boolean(settings.openrouter_allow_fallbacks);
        if (Object.keys(routing).length) config.provider = routing;
    }
    return {
        id: ST_CONNECTION_PROFILE_ID,
        name: 'SillyTavern connection',
        provider: mapping.provider,
        config,
        secretRefs: { apiKey: connection.secretKey || mapping.secretKey },
    };
}

function profileMatchesDraft(profile, draft) {
    return Boolean(profile) && profile.provider === draft.provider && profile.name === draft.name
        && JSON.stringify(asObject(profile.config)) === JSON.stringify(draft.config)
        && JSON.stringify(asObject(profile.secretRefs)) === JSON.stringify(draft.secretRefs);
}

export async function resolvePreferredProfileId({
    headers = {},
    fetchImpl = globalThis.fetch,
    connection,
    mutationId,
} = {}) {
    await flushNativeSettingsSource();
    const draft = connection ? buildGenerationProfileDraft(connection) : null;
    const response = await fetchImpl('/api/multihog/profiles', { headers });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, 'Generation profiles could not be loaded.');
    const profiles = Array.isArray(result.profiles) ? result.profiles : [];
    const snapshot = profiles.find(profile => profile.id === ST_CONNECTION_PROFILE_ID);
    // A saved agent profile must never become the Narrator merely because it was first in a list.
    const preferred = snapshot || null;
    if (connection && !draft) return null;
    if (draft && (!preferred || preferred.id === ST_CONNECTION_PROFILE_ID) && !profileMatchesDraft(preferred, draft)) {
        const saved = await postJson('/api/multihog/profiles/save', {
            ...draft,
            expectedRevision: Number(snapshot?.revision || 0),
            mutationId: mutationId || crypto.randomUUID(),
        }, { headers, fetchImpl });
        return saved.id || null;
    }
    return preferred?.id || null;
}

/** True when the committed tracker memo declares an active combat block. */
export { isCombatMemoActive };

function asChatMessageText(value) {
    return typeof value === 'string' ? value : '';
}

function runInterruptMessages(run) {
    if (Array.isArray(run?.interruptMessages) && run.interruptMessages.length) {
        return run.interruptMessages;
    }
    if (Array.isArray(run?.draft?.payload?.interruptMessages) && run.draft.payload.interruptMessages.length) {
        return run.draft.payload.interruptMessages;
    }
    return [];
}

function syncInterruptMessages(messages, run, assistantId) {
    const terminalDiscarded = isTerminalGenerationStatus(run.status) && !run.selectedVariantId && !run.assistantMessage;
    const terminalAbortedVariant = ['swipe', 'continue'].includes(run.mode)
        && isTerminalGenerationStatus(run.status) && !run.draft && !runInterruptMessages(run).length;
    if (terminalDiscarded || terminalAbortedVariant) {
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i]?.extra?.source_run_id === run.id && messages[i]?.message_id !== assistantId) {
                messages.splice(i, 1);
            }
        }
        return 0;
    }
    const interrupts = runInterruptMessages(run);
    if (!interrupts.length || !assistantId) return 0;
    let assistantIndex = messages.findIndex(message => message?.message_id === assistantId);
    if (assistantIndex < 0) return 0;
    const existingIds = new Set(messages.map(message => message?.message_id).filter(Boolean));
    let addedCount = 0;
    for (const item of interrupts) {
        if (!item?.message_id || existingIds.has(item.message_id)) continue;
        messages.splice(assistantIndex, 0, structuredClone(item));
        existingIds.add(item.message_id);
        assistantIndex += 1;
        addedCount += 1;
    }
    return addedCount;
}

function snapshotKey(data) {
    try {
        return JSON.stringify({
            status: data?.status || '',
            revision: data?.draft?.revision || 0,
            mes: asChatMessageText(data?.draft?.payload?.mes),
            interruptCount: runInterruptMessages(data).length,
            error: data?.error || null,
            selectedVariantId: data?.selectedVariantId || null,
            activitySequence: data?.activity?.at(-1)?.sequence || 0,
            jobs: (Array.isArray(data?.jobs) ? data.jobs : []).map(job => `${job?.id}:${job?.status}:${job?.attempts}`),
        });
    } catch {
        return '';
    }
}

/** Keep ST swipe fields as strings so regex/prompt dry-runs do not see object mes values. */
export function ensureAssistantMessageShape(message, mes = message?.mes) {
    if (!message || typeof message !== 'object') return message;
    message.mes = asChatMessageText(mes);
    message.swipes = Array.isArray(message.swipes) && message.swipes.length
        ? message.swipes.map(item => asChatMessageText(item))
        : [message.mes];
    if (typeof message.swipe_id !== 'number' || message.swipe_id < 0 || message.swipe_id >= message.swipes.length) {
        message.swipe_id = 0;
    }
    message.swipes[message.swipe_id] = message.mes;
    if (!Array.isArray(message.swipe_info) || message.swipe_info.length < message.swipes.length) {
        message.swipe_info = message.swipes.map(() => ({
            send_date: message.send_date,
            extra: {},
        }));
    }
    return message;
}

export function applyRunSnapshotToMessages(messages, run) {
    if (!run || !Array.isArray(messages)) return messages;
    const assistantId = run.assistantMessageId;
    const canonicalPayload = run.assistantMessage?.payload;
    const visiblePayload = canonicalPayload || run.draft?.payload;
    if (['swipe', 'continue'].includes(run.mode) && assistantId) {
        const assistant = messages.find(message => message.message_id === assistantId);
        if (!assistant) return messages;
        syncInterruptMessages(messages, run, assistantId);
        if (canonicalPayload && (run.selectedVariantId || isTerminalGenerationStatus(run.status))) {
            for (const key of ['swipes', 'swipe_info', 'swipe_id']) {
                if (!Object.hasOwn(canonicalPayload, key)) delete assistant[key];
            }
            Object.assign(assistant, canonicalPayload, { message_id: assistantId });
            assistant.extra = { ...canonicalPayload.extra, streaming: false };
            return messages;
        }
        const swipePayload = run.draft?.payload;
        if (run.selectedVariantId || isTerminalGenerationStatus(run.status) || !swipePayload) return messages;
        assistant.swipes ||= [String(assistant.mes || '')];
        assistant.swipe_info ||= assistant.swipes.map(() => ({ extra: {} }));
        const draftIndex = assistant.extra?.streaming && Number(assistant.swipe_id) === assistant.swipes.length - 1
            ? assistant.swipe_id : assistant.swipes.length;
        assistant.swipe_id = draftIndex;
        assistant.mes = asChatMessageText(swipePayload.mes);
        assistant.swipes[draftIndex] = assistant.mes;
        assistant.swipe_info[draftIndex] = { extra: { ...swipePayload.extra } };
        assistant.extra = { ...swipePayload.extra, streaming: true };
        return messages;
    }
    if (assistantId && visiblePayload) {
        let assistant = messages.find(message => message.message_id === assistantId);
        if (!assistant) {
            assistant = {
                message_id: assistantId,
                name: visiblePayload.name || 'Narrator',
                is_user: false,
                is_system: false,
                mes: '',
                extra: {},
            };
            messages.push(assistant);
        }
        const addedInterruptCount = syncInterruptMessages(messages, run, assistantId);
        if (canonicalPayload) Object.assign(assistant, canonicalPayload, { message_id: assistantId });
        if (visiblePayload.name) assistant.name = visiblePayload.name;
        ensureAssistantMessageShape(assistant, visiblePayload.mes);
        const baseExtra = canonicalPayload ? { ...canonicalPayload.extra } : { ...assistant.extra };
        if (!canonicalPayload && addedInterruptCount > 0) {
            delete baseExtra.reasoning;
            delete baseExtra.reasoning_type;
            delete baseExtra.reasoning_duration;
            delete baseExtra.reasoning_display_text;
            delete baseExtra.display_text;
        }
        assistant.extra = {
            ...baseExtra,
            ...visiblePayload.extra,
            streaming: Boolean(run.draft && !run.selectedVariantId && run.status === 'streaming'),
        };
    } else if (assistantId) {
        syncInterruptMessages(messages, run, assistantId);
    }
    if (assistantId && (run.status === 'finalized' || run.selectedVariantId || isTerminalGenerationStatus(run.status))) {
        const assistant = messages.find(message => message.message_id === assistantId);
        if (assistant) assistant.extra = { ...assistant.extra, streaming: false };
    }
    return messages;
}

function namedCompletionPreset(context, name) {
    const wanted = String(name || '').trim();
    if (!wanted) return {};
    const preset = context?.getPresetManager?.('openai')?.getCompletionPresetByName?.(wanted);
    if (preset && typeof preset === 'object') return preset;
    throw new Error('The selected Chat Completion preset no longer exists.');
}

async function stableProfileSuffix(value) {
    const bytes = new TextEncoder().encode(String(value || 'profile'));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function saveProfileDraft(draft, existing, { headers, fetchImpl }) {
    if (existing && profileMatchesDraft(existing, draft)) return existing;
    try {
        return await postJson('/api/multihog/profiles/save', {
            ...draft,
            expectedRevision: Number(existing?.revision || 0),
            mutationId: crypto.randomUUID(),
        }, { headers, fetchImpl });
    } catch (error) {
        if (error.code !== 'REVISION_CONFLICT') throw error;
        const response = await fetchImpl('/api/multihog/profiles', { headers });
        const result = await readJson(response);
        if (!response.ok) throw requestError(result, response.status, 'Generation profiles could not be reloaded.');
        const current = (result.profiles || []).find(profile => profile.id === draft.id) || null;
        if (current && profileMatchesDraft(current, draft)) return current;
        // Never turn a conflicting profile update into last-write-wins.
        throw error;
    }
}

/** Resolve a saved SQLite profile or capture the native connection without changing it. */
export async function resolveUtilityGenerationProfile({
    settings = {}, context, headers,
    fetchImpl = globalThis.fetch, profileKey = 'utility',
} = {}) {
    await flushNativeSettingsSource();
    const requestHeaders = headers || context?.getRequestHeaders?.() || {};
    const source = String(settings.connectionSource || 'default');
    const selectedId = String(settings.connectionProfileId || '');
    const presetId = String(settings.completionPresetId || '');
    const maxTokens = settings.maxTokens;
    const sampler = captureCompletionSampler(namedCompletionPreset(context, presetId));
    let nativeDraft = null;
    if (source === 'default') {
        if (!context) throw new Error('The native connection is unavailable.');
        const live = asObject(context.chatCompletionSettings);
        nativeDraft = buildGenerationProfileDraft({
            mainApi: context.mainApi, chatCompletionSettings: live,
            chatCompletionSource: live.chat_completion_source,
            model: context.getChatCompletionModel?.(live) || '',
            max_tokens: maxTokens || live.openai_max_tokens,
        });
        if (!nativeDraft) throw new Error('The active connection is not supported by server-owned generation.');
    }
    const profiles = await listGenerationProfiles({ headers: requestHeaders, fetchImpl });
    const saved = new Map(profiles.map(profile => [profile.id, profile]));
    let draft;
    if (source === 'profile') {
        const selected = saved.get(selectedId);
        if (!selected) throw new Error('The selected saved generation profile no longer exists. Select a profile in Connections.');
        if (!presetId && !maxTokens) return selected;
        draft = { ...selected, config: applyCompletionPreset(selected.config, sampler) };
        if (maxTokens) draft.config.max_tokens = Number(maxTokens);
    } else if (source === 'default') {
        draft = nativeDraft;
        draft.config = applyCompletionPreset(draft.config, sampler);
        if (maxTokens) draft.config.max_tokens = Number(maxTokens);
    } else {
        throw new Error('The ' + source + ' browser connection mode is not available to server-owned generation. Select Default or a saved profile.');
    }
    // One automatic snapshot per caller, not an accumulating row for every preset/model choice.
    // Queued runs already own an immutable copy; changing this row cannot redirect them.
    draft.id = 'st-utility-' + await stableProfileSuffix(profileKey);
    return saveProfileDraft(draft, saved.get(draft.id), { headers: requestHeaders, fetchImpl });
}

function numericSetting(source, key) {
    const value = source?.[key];
    return value != null && Number.isFinite(Number(value)) ? Number(value) : undefined;
}

const SERVER_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const COMPLETION_SAMPLER_KEYS = Object.freeze([
    'temp_openai', 'openai_max_tokens', 'pres_pen_openai', 'freq_pen_openai', 'top_p_openai',
    'top_k_openai', 'min_p_openai', 'top_a_openai', 'repetition_penalty_openai', 'seed',
    'reasoning_effort', 'show_thoughts', 'openrouter_providers', 'openrouter_allow_fallbacks',
]);
const PRESET_SAMPLER_NAMES = Object.freeze({
    temp_openai: 'temperature',
    pres_pen_openai: 'presence_penalty',
    freq_pen_openai: 'frequency_penalty',
    top_p_openai: 'top_p',
    top_k_openai: 'top_k',
    min_p_openai: 'min_p',
    top_a_openai: 'top_a',
    repetition_penalty_openai: 'repetition_penalty',
});

/** Capture only sampler policy, never a preset's prompts, credentials or connection identity. */
export function captureCompletionSampler(preset) {
    if (!preset) return null;
    const sampler = {};
    for (const key of COMPLETION_SAMPLER_KEYS) {
        const nativeKey = PRESET_SAMPLER_NAMES[key] ?? key;
        if (Object.hasOwn(preset, nativeKey)) sampler[key] = structuredClone(preset[nativeKey]);
        else if (Object.hasOwn(preset, key)) sampler[key] = structuredClone(preset[key]);
    }
    return sampler;
}

/** Translate SillyTavern's reasoning selector into the provider-normalized server contract. */
export function normalizeServerReasoningEffort(value) {
    const effort = String(value || '').trim().toLowerCase();
    if (!effort || effort === 'auto') return '';
    if (effort === 'min') return 'minimal';
    return SERVER_REASONING_EFFORTS.has(effort) ? effort : '';
}

/** Apply a sampler preset without changing provider, model, endpoint or credentials. */
export function applyCompletionPreset(baseConfig = {}, preset = {}) {
    const config = structuredClone(baseConfig);
    const fields = {
        temperature: 'temp_openai', max_tokens: 'openai_max_tokens',
        presence_penalty: 'pres_pen_openai', frequency_penalty: 'freq_pen_openai',
        top_p: 'top_p_openai', top_k: 'top_k_openai', min_p: 'min_p_openai',
        top_a: 'top_a_openai', repetition_penalty: 'repetition_penalty_openai', seed: 'seed',
    };
    for (const [target, source] of Object.entries(fields)) {
        const value = numericSetting(preset, source);
        if (value !== undefined) config[target] = value;
    }
    if (Object.hasOwn(preset, 'reasoning_effort')) {
        const effort = normalizeServerReasoningEffort(preset.reasoning_effort);
        if (effort) config.reasoning = { effort, exclude: preset.show_thoughts !== true };
        else delete config.reasoning;
    }
    if (Array.isArray(preset.openrouter_providers)) {
        config.provider = { ...asObject(config.provider), order: preset.openrouter_providers.slice() };
    }
    if (preset.openrouter_allow_fallbacks != null) {
        config.provider = { ...asObject(config.provider), allow_fallbacks: Boolean(preset.openrouter_allow_fallbacks) };
    }
    return config;
}

/**
 * Resolve the immutable Narrator profile for one turn. Combat configuration
 * selects a server-owned snapshot; it never mutates SillyTavern's live profile
 * or completion preset.
 */
export async function resolveNarratorGenerationProfile({
    settings = {}, connection, presetsByName = {}, headers = {}, fetchImpl = globalThis.fetch,
} = {}) {
    await flushNativeSettingsSource();
    const combatRequested = settings.enabled === true && settings.paused !== true
        && settings.combatProfileAutoSwitch === true && isCombatMemoActive(settings.currentMemo);
    if (!combatRequested) return resolvePreferredProfileId({ headers, fetchImpl, connection });
    const profileId = settings.combatConnectionProfileId;
    const presetName = String(settings.combatCompletionPresetId || '');
    const preset = presetName ? captureCompletionSampler(presetsByName[presetName]) : null;
    const profiles = await listGenerationProfiles({ headers, fetchImpl });
    const selected = profiles.find(profile => profile.id === profileId);
    if (!selected) {
        const error = new Error('The selected combat generation profile no longer exists.');
        error.code = 'COMBAT_PROFILE_NOT_FOUND'; throw error;
    }
    if (!presetName) return selected.id;
    if (!preset) throw new Error('The selected combat completion preset no longer exists.');
    const draft = { ...selected, id: 'st-combat-narrator',
        name: 'Combat Narrator: ' + selected.name,
        config: { ...applyCompletionPreset(selected.config, preset), stream: true } };
    return (await saveProfileDraft(draft, profiles.find(profile => profile.id === draft.id), { headers, fetchImpl })).id;
}

/** Capture configured saved profiles and sampler overrides before queuing a turn. */
export async function syncAgentGenerationProfiles({
    settings = {}, connection, presetsByName = {}, headers = {}, fetchImpl = globalThis.fetch,
} = {}) {
    await flushNativeSettingsSource();
    const requested = Object.entries(AGENT_CONNECTION_BINDINGS).map(([kind, [sourceKey, profileKey, presetKey]]) => {
        const presetName = String(settings[presetKey] || '');
        return { kind, source: String(settings[sourceKey] || 'default'), profileId: String(settings[profileKey] || ''),
            presetName, preset: presetName ? captureCompletionSampler(presetsByName[presetName]) : null };
    });
    const nativeDraft = buildGenerationProfileDraft(connection || {});
    const profiles = await listGenerationProfiles({ headers, fetchImpl });
    const saved = new Map(profiles.map(profile => [profile.id, profile]));
    const bindings = {};
    for (const { kind, source, profileId, presetName, preset } of requested) {
        if (source === 'default' && !presetName) continue;
        if (!['default', 'profile'].includes(source)) {
            throw new Error('The configured ' + kind + ' ' + source + ' connection is not available to server-owned generation.');
        }
        const selected = source === 'profile' ? saved.get(profileId) : nativeDraft;
        if (!selected) throw new Error('The assigned ' + kind + ' generation profile no longer exists or is unsupported.');
        if (!presetName) { bindings[kind] = selected.id; continue; }
        if (!preset) throw new Error('The assigned ' + kind + ' completion preset no longer exists.');
        const id = 'st-agent-' + kind;
        const draft = { ...selected, id, config: applyCompletionPreset(selected.config, preset) };
        bindings[kind] = (await saveProfileDraft(draft, saved.get(id), { headers, fetchImpl })).id;
    }
    return bindings;
}

/** Adopt revisions committed by this browser's server-owned generation run. */
export function applyRunSnapshotToChatIdentity(run) {
    const identity = getChatIdentity();
    const revision = Number(run?.chatRevision || 0);
    if (identity.state !== 'loaded' || run?.chatId !== identity.chatId
        || revision < identity.revision || !run?.loadToken) return identity;
    return setLoadedChatIdentity({ ...identity, revision, loadToken: run.loadToken });
}

function defaultEventSourceFactory(url) {
    if (typeof EventSource !== 'function') {
        throw new Error('EventSource is required to subscribe to generation events.');
    }
    return new EventSource(url);
}

export function followGenerationEvents(runId, {
    eventSourceFactory = defaultEventSourceFactory,
    lastEventId = 0,
    onEvent,
    fetchImpl = globalThis.fetch,
    headers = {},
    pollIntervalMs = 250,
} = {}) {
    const url = Number(lastEventId) > 0
        ? `/api/generation/${runId}/events?after=${Number(lastEventId)}`
        : `/api/generation/${runId}/events`;
    const source = eventSourceFactory(url);
    let closed = false;
    let pollTimer = null;
    let pollInFlight = false;
    const pollController = new AbortController();
    let lastPollKey = '';
    const waiters = [];
    const queued = [];

    const push = (event) => {
        if (closed) return;
        onEvent?.(event);
        if (waiters.length) waiters.shift()(event);
        else queued.push(event);
    };

    const handle = (type, message) => {
        let data = message?.data;
        if (typeof data === 'string') {
            try { data = JSON.parse(data); } catch { /* keep raw */ }
        }
        if (type === 'generation:snapshot') lastPollKey = snapshotKey(data);
        push({
            type,
            data,
            id: message?.lastEventId || message?.id || null,
        });
    };

    const MAX_CONSECUTIVE_POLL_FAILURES = 20;
    let pollFailures = 0;
    const pollSnapshot = async () => {
        if (closed || pollInFlight || pollIntervalMs <= 0) return;
        pollInFlight = true;
        try {
            const data = await getJson(`/api/generation/${runId}`, { headers, fetchImpl, signal: pollController.signal });
            pollFailures = 0;
            if (closed || !data) return;
            const key = snapshotKey(data);
            if (!key || key === lastPollKey) return;
            lastPollKey = key;
            push({ type: 'generation:snapshot', data, id: null });
        } catch (error) {
            if (closed) return;
            // EventSource remains the primary path; polling recovers when SSE is buffered or dropped.
            // But if polling itself is broken (e.g. the run vanished), do not loop forever in silence.
            pollFailures += 1;
            if (pollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                if (pollTimer) clearInterval(pollTimer);
                pollTimer = null;
                handle('generation:error', {
                    data: JSON.stringify({
                        error: error?.message || 'Generation status polling failed repeatedly.',
                        code: error?.code || 'GENERATION_POLL_FAILED',
                    }),
                });
            }
        } finally { pollInFlight = false; }
    };

    for (const type of EVENT_TYPES) {
        source.addEventListener?.(type, message => handle(type, message));
    }
    if (typeof source.onerror !== 'undefined') {
        source.onerror = () => {
            // A closed EventSource is not fatal when HTTP polling can still observe the run.
            if (Number(source.readyState) === 2 && pollIntervalMs <= 0) {
                handle('generation:error', { data: '{"error":"Generation event stream failed.","code":"GENERATION_STREAM_CLOSED"}' });
            }
        };
    }
    if (pollIntervalMs > 0) {
        void pollSnapshot();
        pollTimer = setInterval(() => { void pollSnapshot(); }, pollIntervalMs);
        pollTimer.unref?.();
    }

    return {
        source,
        close() {
            if (closed) return;
            closed = true;
            pollController.abort();
            if (pollTimer) clearInterval(pollTimer);
            source.close?.();
            while (waiters.length) waiters.shift()(null);
        },
        async *events() {
            try {
                while (!closed) {
                    const event = queued.length ? queued.shift() : await new Promise(resolve => waiters.push(resolve));
                    if (!event) return;
                    yield event;
                    const status = event.data?.status;
                    if (event.type === 'generation:error') return;
                    if (event.type === 'generation:snapshot' && isTerminalGenerationStatus(status)) return;
                    // Lifecycle events precede the authoritative snapshot in the same SSE batch.
                    // Stopping on generation:failed would strand the UI before it saw failed jobs.
                }
            } finally {
                this.close();
            }
        },
    };
}

export async function startServerGeneration({
    identity = getChatIdentity(),
    text,
    source = 'first-party',
    mode = 'append',
    targetMessageId = null,
    instruction,
    callerSignal,
    continuationPrefix,
    skipWIAN,
    speakerAvatar,
    name = 'Player',
    attachments,
    profileId = null,
    agentProfileIds = {},
    mutationId = crypto.randomUUID(),
    headers = {},
    fetchImpl = globalThis.fetch,
    eventSourceFactory = defaultEventSourceFactory,
    onEvent,
    pollIntervalMs = 250,
    barrierPollIntervalMs = 500,
    signal = getChatViewSignal(),
} = {}) {
    if (!canStartServerGeneration(identity)) {
        const error = new Error('A successfully loaded chat is required to start server generation.');
        error.code = 'LOAD_TOKEN_REQUIRED';
        throw error;
    }
    const body = {
        chatId: identity.chatId,
        expectedRevision: identity.revision,
        loadToken: identity.loadToken,
        mutationId,
        profileId,
        ...(Object.keys(asObject(agentProfileIds)).length ? { agentProfileIds: structuredClone(agentProfileIds) } : {}),
        ...(instruction !== undefined ? { instruction } : {}),
        ...(continuationPrefix !== undefined ? { continuationPrefix } : {}),
        ...(skipWIAN !== undefined ? { skipWIAN } : {}),
        ...(speakerAvatar !== undefined ? { speakerAvatar } : {}),
        ...(mode !== 'append' ? { mode, targetMessageId } : {
            userMessage: { name, is_user: true, mes: String(text ?? ''), extra: { ...attachments, source } },
        }),
    };
    await flushNativeSettingsSource();
    callerSignal?.throwIfAborted();
    const queueSignal = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
    assertBarrierTarget(body, queueSignal);
    let queued;
    try {
        queued = await postJson('/api/generation/start', body, { headers, fetchImpl });
    } catch (error) {
        queued = await recoverQueuedGeneration(error, body, { headers, fetchImpl, barrierPollIntervalMs, signal: queueSignal });
    }
    const active = getChatIdentity();
    if (!signal.aborted && queued.chatId === identity.chatId && active.chatId === identity.chatId
        && active.state === 'loaded' && active.revision <= Number(queued.revision || 0)) {
        setLoadedChatIdentity({ ...active, ...queued });
    }
    // The POST may have committed while navigation detached the viewer. Do not start another subscription.
    const stream = signal.aborted ? { close() {}, async *events() {} } : followGenerationEvents(queued.runId, {
        eventSourceFactory, onEvent, fetchImpl, headers, pollIntervalMs,
    });
    if (!callerSignal) return { ...queued, ...stream };
    const cancel = async () => {
        const request = { headers, fetchImpl };
        const current = await getServerGeneration(queued.runId, request);
        if (isTerminalGenerationStatus(current.status) || current.selectedVariantId) return;
        await abortServerGeneration(queued.runId, { ...request, expectedRevision: current.chatRevision });
    };
    const onAbort = () => {
        void cancel().catch(error => console.warn('Could not cancel the queued generation.', error));
    };
    callerSignal.addEventListener('abort', onAbort, { once: true });
    if (callerSignal.aborted) onAbort();
    const close = () => {
        callerSignal.removeEventListener('abort', onAbort);
        stream.close();
    };
    return { ...queued, close, async *events() {
        try { yield* stream.events(); }
        finally { close(); }
    } };
}


/** Queue UI intent only; committed transcript, memo and prompts are composed on the server. */
export async function startServerTrackerTask({ profileId, expectedProfileRevision, options = {},
    mutationId = crypto.randomUUID(), headers = {}, fetchImpl = globalThis.fetch,
    eventSourceFactory = defaultEventSourceFactory, pollIntervalMs = 250, barrierPollIntervalMs = 500,
    signal = getChatViewSignal() } = {}) {
    return startServerManualTask('/api/generation/tracker/start', { profileId, expectedProfileRevision, options,
        mutationId, headers, fetchImpl, eventSourceFactory, pollIntervalMs, barrierPollIntervalMs, signal });
}

export function startServerEvolutionTask(options = {}) {
    return startServerManualTask('/api/generation/evolution/start', options);
}

export function startServerLorebookTask(options = {}) {
    return startServerManualTask('/api/generation/lorebook/start', options);
}

export function startServerUpdaterTask(options = {}) {
    return startServerManualTask('/api/generation/updater/start', options);
}

export function startServerWorldTask(options = {}) {
    return startServerManualTask('/api/generation/world/start', options);
}

export function startServerArchitectTask(options = {}) {
    return startServerManualTask('/api/generation/architect/start', options);
}

export function getServerArchitectReferences({ identity = getChatIdentity(), headers = {}, fetchImpl = globalThis.fetch } = {}) {
    if (!canStartServerGeneration(identity)) throw Object.assign(new Error('Load a chat before choosing map references.'), { code: 'LOAD_TOKEN_REQUIRED' });
    return postJson('/api/generation/architect/references', { chatId: identity.chatId, expectedRevision: identity.revision,
        loadToken: identity.loadToken, mutationId: crypto.randomUUID() }, { headers, fetchImpl });
}

async function startServerManualTask(queueUrl, { profileId, expectedProfileRevision, options = {},
    mutationId = crypto.randomUUID(), headers = {}, fetchImpl = globalThis.fetch,
    eventSourceFactory = defaultEventSourceFactory, pollIntervalMs = 250, barrierPollIntervalMs = 500,
    signal = getChatViewSignal() } = {}) {
    const identity = getChatIdentity();
    if (!canStartServerGeneration(identity)) throw Object.assign(new Error('A loaded chat is required to run the agent.'),
        { code: 'LOAD_TOKEN_REQUIRED' });
    const body = { chatId: identity.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken,
        mutationId, profileId, expectedProfileRevision, options: structuredClone(options) };
    await flushNativeSettingsSource();
    assertBarrierTarget(body, signal);
    let queued;
    try { queued = await postJson(queueUrl, body, { headers, fetchImpl }); }
    catch (error) { queued = await recoverQueuedGeneration(error, body, { headers, fetchImpl,
        barrierPollIntervalMs, signal, queueUrl }); }
    const stream = signal.aborted ? { close() {}, async *events() {} } : followGenerationEvents(queued.runId,
        { eventSourceFactory, fetchImpl, headers, pollIntervalMs });
    return { ...queued, mode: 'manual', ...stream };
}

export function abortServerGeneration(runId, { expectedRevision, mutationId = crypto.randomUUID(), cancelPostTurn = false, ...options } = {}) {
    return postJson(`/api/generation/${runId}/abort`, {
        expectedRevision, mutationId, ...(cancelPostTurn ? { cancelPostTurn: true } : {}),
    }, options);
}

export function retryServerGeneration(runId, { expectedRevision, mutationId = crypto.randomUUID(), ...options } = {}) {
    return postJson(`/api/generation/${runId}/retry`, { expectedRevision, mutationId }, options);
}

export function getServerGeneration(runId, options = {}) {
    return getJson(`/api/generation/${runId}`, options);
}

export async function getActiveServerGeneration(chatId, options = {}) {
    const result = await getJson(`/api/generation/active?chatId=${encodeURIComponent(chatId)}`, options);
    return result?.run || null;
}

export function continueServerGenerationStale(runId, { jobIds, inputRevisions, expectedRevision, mutationId = crypto.randomUUID(),
    headers, fetchImpl } = {}) {
    return postJson(`/api/generation/${runId}/continue-stale`, {
        jobIds, inputRevisions, expectedRevision, mutationId,
    }, { headers, fetchImpl });
}

export function resumeServerClientTool(runId, { jobId, mutationId, toolResult, expectedRevision, headers, fetchImpl } = {}) {
    return postJson(`/api/generation/${runId}/client-tool`, { jobId, mutationId, toolResult, expectedRevision }, { headers, fetchImpl });
}
