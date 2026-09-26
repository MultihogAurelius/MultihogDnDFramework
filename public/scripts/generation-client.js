import { getChatIdentity, setLoadedChatIdentity } from './chat-state-client.js';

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
const AUXILIARY_PROFILE_PREFIXES = Object.freeze(['st-agent-', 'st-utility-', 'st-combat-']);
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
const AGENT_CONNECTION_BINDINGS = Object.freeze({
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
    return Boolean(run?.selectedVariantId) && !['failed', 'aborted'].includes(String(run?.status || ''));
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

async function getJson(url, { headers = {}, fetchImpl = globalThis.fetch } = {}) {
    const response = await fetchImpl(url, {
        method: 'GET',
        cache: 'no-store',
        headers,
    });
    // A 304 has no body: a caching proxy or an ETag-aware server can send one even though the
    // caller asked not to cache. Treat it as "nothing new" instead of an error so polling loops
    // do not spin forever mistaking every revalidation for a failed request.
    if (response.status === 304) return null;
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, `Request failed with HTTP ${response.status}.`);
    return result;
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function barrierFailure(status) {
    const error = new Error('Required post-turn work failed.');
    error.code = 'TURN_BARRIER_FAILED';
    error.status = 409;
    error.details = { jobs: status?.failed || [] };
    return error;
}

function assertBarrierTarget(body) {
    const identity = getChatIdentity();
    if (identity.state !== 'loaded' || identity.chatId !== body.chatId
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
}) {
    if (error.code !== 'TURN_BARRIER_PENDING') throw error;
    const statusUrl = `/api/multihog/jobs/status?chatId=${encodeURIComponent(body.chatId)}`;
    while (true) {
        await wait(Math.max(0, Number(barrierPollIntervalMs) || 0));
        assertBarrierTarget(body);
        const status = await getJson(statusUrl, { headers, fetchImpl });
        if (status?.failed?.length) throw barrierFailure(status);
        if (!status?.generationReady) continue;
        try {
            // Reuse the original mutation ID. The rejected transaction never
            // wrote a receipt, and an uncertain retry must remain idempotent.
            return await postJson('/api/generation/start', body, { headers, fetchImpl });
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
    const model = String(connection.model || settings.openai_model || settings.custom_model || '').trim();
    if (!model) return null;
    const endpoint = String(connection.endpoint || settings.custom_url || '').trim();
    if (mapping.provider === 'custom' && !endpoint) return null;
    const config = { model, stream: true };
    if (mapping.provider === 'custom') config.endpoint = endpoint;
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

function isAuxiliaryProfile(profile) {
    const id = String(profile?.id || '');
    return AUXILIARY_PROFILE_PREFIXES.some(prefix => id.startsWith(prefix));
}

export async function resolvePreferredProfileId({
    headers = {},
    fetchImpl = globalThis.fetch,
    connection,
    mutationId,
} = {}) {
    const response = await fetchImpl('/api/multihog/profiles', { headers });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, 'Generation profiles could not be loaded.');
    const profiles = Array.isArray(result.profiles) ? result.profiles : [];
    const draft = connection ? buildGenerationProfileDraft(connection) : null;
    const snapshot = profiles.find(profile => profile.id === ST_CONNECTION_PROFILE_ID);
    const preferred = snapshot || profiles.find(profile => !isAuxiliaryProfile(profile)) || null;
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
export function isCombatMemoActive(memo) {
    const match = String(memo || '').match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
    if (!match) return false;
    const body = match[1].trim();
    return body.length > 0 && !/^END_COMBAT$/i.test(body);
}

function asChatMessageText(value) {
    return typeof value === 'string' ? value : '';
}

function snapshotKey(data) {
    try {
        return JSON.stringify({
            status: data?.status || '',
            revision: data?.draft?.revision || 0,
            mes: asChatMessageText(data?.draft?.payload?.mes),
            error: data?.error || null,
            selectedVariantId: data?.selectedVariantId || null,
            jobs: (Array.isArray(data?.jobs) ? data.jobs : []).map(job => `${job?.id}:${job?.status}`),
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
    if (run.mode === 'swipe' && assistantId) {
        const assistant = messages.find(message => message.message_id === assistantId);
        const swipePayload = run.selectedVariantId ? canonicalPayload : run.draft?.payload;
        if (!assistant || !swipePayload) return messages;
        if (canonicalPayload && run.selectedVariantId) {
            Object.assign(assistant, canonicalPayload, { message_id: assistantId });
            assistant.extra = { ...assistant.extra, streaming: false };
            return messages;
        }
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
        if (visiblePayload.name) assistant.name = visiblePayload.name;
        ensureAssistantMessageShape(assistant, visiblePayload.mes);
        assistant.extra = {
            ...assistant.extra,
            ...visiblePayload.extra,
            streaming: Boolean(run.draft && !run.selectedVariantId && run.status === 'streaming'),
        };
    }
    if (assistantId && (run.status === 'finalized' || run.selectedVariantId || isTerminalGenerationStatus(run.status))) {
        const assistant = messages.find(message => message.message_id === assistantId);
        if (assistant) assistant.extra = { ...assistant.extra, streaming: false };
    }
    return messages;
}

function namedCompletionPreset(context, name) {
    const wanted = String(name || '').trim();
    if (!wanted || typeof context?.getPresetManager !== 'function') return {};
    for (const type of [undefined, 'openai', 'textgenerationwebui']) {
        const manager = type ? context.getPresetManager(type) : context.getPresetManager();
        const preset = manager?.getCompletionPresetByName?.(wanted);
        if (preset && typeof preset === 'object') return preset;
    }
    return {};
}

function stableProfileSuffix(value) {
    const text = String(value || 'profile');
    let hash = 2166136261;
    for (let index = 0; index < text.length; index++) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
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
        return postJson('/api/multihog/profiles/save', {
            ...draft,
            expectedRevision: Number(current?.revision || 0),
            mutationId: crypto.randomUUID(),
        }, { headers, fetchImpl });
    }
}

/** Resolve and snapshot the selected browser connection as a server-owned utility profile. */
export async function resolveUtilityGenerationProfile({
    settings = {},
    context = globalThis.SillyTavern?.getContext?.(),
    headers,
    fetchImpl = globalThis.fetch,
    profileKey = 'utility',
} = {}) {
    if (!context) throw new Error('SillyTavern connection context is unavailable.');
    const requestHeaders = headers || context.getRequestHeaders?.() || {};
    const response = await fetchImpl('/api/multihog/profiles', { headers: requestHeaders });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, 'Generation profiles could not be loaded.');
    const saved = new Map((result.profiles || []).map(profile => [profile.id, profile]));
    const source = String(settings.connectionSource || 'default').trim().toLowerCase();

    if (source === 'profile') {
        const sourceId = String(settings.connectionProfileId || '').trim();
        const sourceProfile = (context.extensionSettings?.connectionManager?.profiles || [])
            .find(profile => String(profile?.id || '') === sourceId);
        if (!sourceProfile) throw new Error('The selected Connection Manager profile no longer exists.');
        const presetName = String(settings.completionPresetId || sourceProfile.preset || '');
        const draft = buildConnectionManagerProfileDraft(
            sourceProfile,
            context.CONNECT_API_MAP || {},
            namedCompletionPreset(context, presetName),
        );
        if (!draft) {
            throw new Error('The selected Connection Manager profile is not supported by server-owned generation.');
        }
        draft.id = `st-utility-${stableProfileSuffix(`${sourceId}:${presetName}:${profileKey}`)}`;
        return saveProfileDraft(draft, saved.get(draft.id), { headers: requestHeaders, fetchImpl });
    }

    if (source !== 'default') {
        throw new Error(`The ${source} browser connection mode is not available to server-owned generation. Select Default or a Connection Profile.`);
    }
    const preset = namedCompletionPreset(context, settings.completionPresetId);
    const live = { ...asObject(context.chatCompletionSettings), ...asObject(preset) };
    const draft = buildGenerationProfileDraft({
        mainApi: context.mainApi,
        chatCompletionSettings: live,
        chatCompletionSource: live.chat_completion_source,
        model: context.getChatCompletionModel?.(live) || '',
        temperature: live.temp_openai,
        max_tokens: settings.maxTokens || live.openai_max_tokens,
    });
    if (!draft) {
        throw new Error('The active connection is not supported by server-owned generation.');
    }
    draft.id = `st-utility-${stableProfileSuffix(`default:${settings.completionPresetId || ''}:${profileKey}`)}`;
    return saveProfileDraft(draft, saved.get(draft.id), { headers: requestHeaders, fetchImpl });
}

function numericSetting(source, key) {
    const value = source?.[key];
    return value != null && Number.isFinite(Number(value)) ? Number(value) : undefined;
}

const SERVER_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** Translate SillyTavern's reasoning selector into the provider-normalized server contract. */
export function normalizeServerReasoningEffort(value) {
    const effort = String(value || '').trim().toLowerCase();
    if (!effort || effort === 'auto') return '';
    if (effort === 'min') return 'minimal';
    return SERVER_REASONING_EFFORTS.has(effort) ? effort : '';
}

/** Convert one Connection Manager profile into a secret-reference-only server profile. */
export function buildConnectionManagerProfileDraft(profile, apiMap = {}, preset = {}) {
    const selected = asObject(apiMap)[String(profile?.api || '')];
    if (selected?.selected !== 'openai') return null;
    const mapping = CONNECTION_PROVIDERS[String(selected.source || '').toLowerCase()];
    const model = String(profile?.model || '').trim();
    if (!mapping || !model) return null;
    const config = { model, stream: false };
    const endpoint = String(profile?.['api-url'] || '').trim();
    if (endpoint) config.endpoint = endpoint;
    const samplerFields = {
        temperature: 'temp_openai',
        max_tokens: 'openai_max_tokens',
        presence_penalty: 'pres_pen_openai',
        frequency_penalty: 'freq_pen_openai',
        top_p: 'top_p_openai',
        top_k: 'top_k_openai',
        min_p: 'min_p_openai',
        top_a: 'top_a_openai',
        repetition_penalty: 'repetition_penalty_openai',
    };
    for (const [target, source] of Object.entries(samplerFields)) {
        const value = numericSetting(preset, source);
        if (value !== undefined) config[target] = value;
    }
    const effort = normalizeServerReasoningEffort(preset?.reasoning_effort);
    if (effort) config.reasoning = { effort, exclude: preset?.show_thoughts !== true };
    const secretId = String(profile?.['secret-id'] || '').trim();
    return {
        name: String(profile?.name || 'Connection profile'),
        provider: mapping.provider,
        config,
        secretRefs: { apiKey: secretId ? { key: mapping.secretKey, id: secretId } : mapping.secretKey },
    };
}

/**
 * Resolve the immutable Narrator profile for one turn. Combat configuration
 * selects a server-owned snapshot; it never mutates SillyTavern's live profile
 * or completion preset.
 */
export async function resolveNarratorGenerationProfile({
    settings = {},
    connection,
    connectionProfiles = [],
    apiMap = {},
    presetsByName = {},
    headers = {},
    fetchImpl = globalThis.fetch,
} = {}) {
    const combatRequested = settings.enabled === true && settings.paused !== true
        && settings.combatProfileAutoSwitch === true
        && isCombatMemoActive(settings.currentMemo)
        && String(settings.combatConnectionProfileId || '').trim();
    if (!combatRequested) {
        return resolvePreferredProfileId({ headers, fetchImpl, connection });
    }

    const selectedId = String(settings.combatConnectionProfileId).trim();
    const sourceProfile = (connectionProfiles || []).find(profile =>
        String(profile?.id || '') === selectedId || String(profile?.name || '') === selectedId);
    if (!sourceProfile) {
        const error = new Error('The selected combat Connection Manager profile no longer exists.');
        error.code = 'COMBAT_PROFILE_NOT_FOUND';
        throw error;
    }
    const presetName = String(settings.combatCompletionPresetId || sourceProfile.preset || '').trim();
    const draft = buildConnectionManagerProfileDraft(
        sourceProfile,
        apiMap,
        asObject(presetsByName)[presetName],
    );
    if (!draft) {
        const error = new Error('The selected combat profile is not supported by server-owned generation.');
        error.code = 'COMBAT_PROFILE_UNSUPPORTED';
        throw error;
    }
    draft.id = 'st-combat-narrator';
    draft.name = `Combat Narrator: ${sourceProfile.name || selectedId}`;
    draft.config.stream = true;

    const response = await fetchImpl('/api/multihog/profiles', { headers });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, 'Generation profiles could not be loaded.');
    const existing = (result.profiles || []).find(profile => profile.id === draft.id) || null;
    const saved = await saveProfileDraft(draft, existing, { headers, fetchImpl });
    return saved.id || draft.id;
}

/** Snapshot every explicitly assigned first-party agent profile before a run is queued. */
export async function syncAgentGenerationProfiles({
    settings = {},
    connectionProfiles = [],
    apiMap = {},
    presetsByName = {},
    headers = {},
    fetchImpl = globalThis.fetch,
} = {}) {
    const response = await fetchImpl('/api/multihog/profiles', { headers });
    const result = await readJson(response);
    if (!response.ok) throw requestError(result, response.status, 'Generation profiles could not be loaded.');
    const saved = new Map((result.profiles || []).map(profile => [profile.id, profile]));
    const sourceProfiles = new Map((connectionProfiles || []).map(profile => [String(profile?.id || ''), profile]));
    const bindings = {};
    for (const [kind, [sourceKey, profileKey, presetKey]] of Object.entries(AGENT_CONNECTION_BINDINGS)) {
        const source = String(settings[sourceKey] || 'default');
        if (source === 'default') continue;
        if (source !== 'profile') {
            throw new Error(`The configured ${kind} ${source} connection is not available to server-owned generation. Select Default or a Connection Profile.`);
        }
        const sourceProfile = sourceProfiles.get(String(settings[profileKey] || ''));
        if (!sourceProfile) throw new Error(`The assigned ${kind} connection profile no longer exists.`);
        const presetName = String(settings[presetKey] || sourceProfile.preset || '');
        const draft = buildConnectionManagerProfileDraft(sourceProfile, apiMap, asObject(presetsByName)[presetName]);
        if (!draft) throw new Error(`The assigned ${kind} connection profile is not supported by server generation.`);
        const id = `st-agent-${kind}`;
        const existing = saved.get(id);
        if (!profileMatchesDraft(existing, draft)) {
            const next = await postJson('/api/multihog/profiles/save', {
                id, ...draft, expectedRevision: Number(existing?.revision || 0), mutationId: crypto.randomUUID(),
            }, { headers, fetchImpl });
            saved.set(id, next);
        }
        bindings[kind] = id;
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
        if (closed || pollIntervalMs <= 0) return;
        try {
            const data = await getJson(`/api/generation/${runId}`, { headers, fetchImpl });
            pollFailures = 0;
            if (closed || !data) return;
            const key = snapshotKey(data);
            if (!key || key === lastPollKey) return;
            lastPollKey = key;
            push({ type: 'generation:snapshot', data, id: null });
        } catch (error) {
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
        }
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
                    if (event.type === 'generation:failed' || event.type === 'generation:finalized') {
                        if (event.type === 'generation:finalized') continue;
                        return;
                    }
                }
            } finally {
                this.close();
            }
        },
    };
}

export async function startServerGeneration({
    text,
    source = 'first-party',
    mode = 'append',
    targetMessageId = null,
    name = 'Player',
    profileId = null,
    agentProfileIds = {},
    mutationId = crypto.randomUUID(),
    headers = {},
    fetchImpl = globalThis.fetch,
    eventSourceFactory = defaultEventSourceFactory,
    onEvent,
    pollIntervalMs = 250,
    barrierPollIntervalMs = 500,
} = {}) {
    const identity = getChatIdentity();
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
        ...(Object.keys(asObject(agentProfileIds)).length ? { agentProfileIds } : {}),
        ...(mode === 'swipe' ? { mode, targetMessageId } : {
            userMessage: { name, is_user: true, mes: String(text ?? ''), extra: { source } },
        }),
    };
    let queued;
    try {
        queued = await postJson('/api/generation/start', body, { headers, fetchImpl });
    } catch (error) {
        queued = await recoverQueuedGeneration(error, body, { headers, fetchImpl, barrierPollIntervalMs });
    }
    const active = getChatIdentity();
    if (queued.chatId === identity.chatId && active.chatId === identity.chatId
        && active.state === 'loaded' && active.revision <= Number(queued.revision || 0)) {
        setLoadedChatIdentity({ ...active, ...queued });
    }
    const stream = followGenerationEvents(queued.runId, {
        eventSourceFactory, onEvent, fetchImpl, headers, pollIntervalMs,
    });
    return { ...queued, ...stream };
}

export async function runServerGenerationTurn(options = {}) {
    const started = await startServerGeneration(options);
    options.view?.onQueued?.(started);
    let narratorCommitted = false;
    for await (const event of started.events()) {
        applyRunSnapshotToChatIdentity(event.data);
        options.view?.onEvent?.(event);
        if (event.type === 'generation:snapshot') {
            options.view?.onSnapshot?.(event.data);
            if (event.data?.draft) options.view?.onDraft?.(event.data.draft, event.data);
            if (!narratorCommitted && isNarratorCommitted(event.data)) {
                narratorCommitted = true;
                options.view?.onNarratorCommitted?.(event.data);
            }
            if (isTerminalGenerationStatus(event.data?.status)) options.view?.onTerminal?.(event.data);
        }
        if (event.type === 'generation:finalized') options.view?.onFinalized?.(event.data);
        if (event.type === 'generation:failed') options.view?.onFailed?.(event.data);
        if (event.type === 'generation:awaiting-client-tool') options.view?.onClientTool?.(event.data);
        if (event.type === 'generation:error') {
            const error = new Error(event.data?.error || 'Generation event stream failed.');
            error.code = event.data?.code || 'GENERATION_ERROR';
            throw error;
        }
    }
    return started;
}

export function abortServerGeneration(runId, options = {}) {
    return postJson(`/api/generation/${runId}/abort`, {}, options);
}

export function retryServerGeneration(runId, options = {}) {
    return postJson(`/api/generation/${runId}/retry`, {}, options);
}

export function getServerGeneration(runId, options = {}) {
    return getJson(`/api/generation/${runId}`, options);
}

export function continueServerGenerationStale(runId, { jobIds, inputRevisions, mutationId = crypto.randomUUID(),
    headers, fetchImpl } = {}) {
    return postJson(`/api/generation/${runId}/continue-stale`, {
        jobIds, inputRevisions, mutationId,
    }, { headers, fetchImpl });
}

export function resumeServerClientTool(runId, { jobId, mutationId, toolResult, headers, fetchImpl } = {}) {
    return postJson(`/api/generation/${runId}/client-tool`, { jobId, mutationId, toolResult }, { headers, fetchImpl });
}
