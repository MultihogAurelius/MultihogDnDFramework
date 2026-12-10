import { composeNarratorMessages } from '../../public/scripts/multihog/prompt-snapshot.js';
import { OPENROUTER_HEADERS } from '../constants.js';
import { SECRET_KEYS } from '../secret-keys.js';
import { color, getConfigValue } from '../util.js';
import { MultihogStateError } from './errors.js';
import crypto from 'node:crypto';
import { measureProviderRequest, normalizeProviderUsage } from './provider-accounting.js';
import { observeProviderUsage } from './provider-usage-observer.js';
import { sanitizeProviderErrorBody } from './provider-error-body.js';

const PROVIDER_CHAT_URLS = Object.freeze({
    openai: 'https://api.openai.com/v1/chat/completions',
    openrouter: 'https://openrouter.ai/api/v1/chat/completions',
    groq: 'https://api.groq.com/openai/v1/chat/completions',
    deepseek: 'https://api.deepseek.com/chat/completions',
    mistralai: 'https://api.mistral.ai/v1/chat/completions',
    togetherai: 'https://api.together.xyz/v1/chat/completions',
    fireworks: 'https://api.fireworks.ai/inference/v1/chat/completions',
    xai: 'https://api.x.ai/v1/chat/completions',
    moonshot: 'https://api.moonshot.ai/v1/chat/completions',
    aimlapi: 'https://api.aimlapi.com/v1/chat/completions',
    electronhub: 'https://api.electronhub.ai/v1/chat/completions',
    nanogpt: 'https://nano-gpt.com/api/v1/chat/completions',
    chutes: 'https://llm.chutes.ai/v1/chat/completions',
    pollinations: 'https://gen.pollinations.ai/v1/chat/completions',
    siliconflow: 'https://api.siliconflow.com/v1/chat/completions',
    custom: '',
});

const SENSITIVE_HEADER_NAMES = Object.freeze(['authorization', 'x-api-key', 'api-key', 'cookie']);
const MAX_COMPLETION_TOKENS = 131_072;
const PROVIDER_TIMEOUT_MS = 180_000;
// Streaming requests are bounded by inactivity (any bytes reset it) plus a hard ceiling,
// so slow reasoning models that keep the connection busy are not cut off at a fixed total.
const PROVIDER_STREAM_IDLE_MS = 180_000;
const PROVIDER_STREAM_MAX_MS = 30 * 60_000;
const SSE_DONE = Symbol('provider stream completed');
const LOG_PROVIDER_REQUESTS = process.env.NODE_ENV !== 'test'
    && getConfigValue('logging.multihogProviderRequests', true, 'boolean') !== false;
const LOG_PROVIDER_REQUEST_BODIES = LOG_PROVIDER_REQUESTS
    && getConfigValue('logging.multihogProviderRequestBodies', false, 'boolean');
const MAX_TRACE_SECTION = 128 * 1024;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const PROVIDER_REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** Normalize stored profiles defensively, including snapshots created by older clients. */
export function normalizeProviderReasoning(value) {
    const source = asObject(value);
    const reasoning = {};
    const effort = String(source.effort || '').trim().toLowerCase();
    if (effort === 'min') reasoning.effort = 'minimal';
    else if (PROVIDER_REASONING_EFFORTS.has(effort)) reasoning.effort = effort;
    if (source.exclude != null) reasoning.exclude = Boolean(source.exclude);
    return reasoning;
}

function secretValues(secrets) {
    return Object.values(asObject(secrets))
        .map(value => String(value || ''))
        .filter(Boolean);
}

function secretSpellings(secrets) {
    return [...new Set(secretValues(secrets).flatMap(secret => [
        secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret),
    ]))].sort((a, b) => b.length - a.length);
}

/** Replace resolved secret material so it cannot leak through errors or events. */
export function redactSecrets(value, secrets) {
    const needles = secretSpellings(secrets);
    if (!needles.length) return value;
    const replace = text => needles.reduce((result, secret) => result.split(secret).join('[redacted]'), String(text));
    const redact = child => {
        if (typeof child === 'string') return replace(child);
        if (!child || typeof child !== 'object') return child;
        if (Array.isArray(child)) return child.map(redact);
        return Object.fromEntries(Object.entries(child).map(([key, item]) => [replace(key), redact(item)]));
    };
    return redact(value);
}

/** Hold only a trailing partial credential, which may finish in the next SSE frame. */
function createStreamRedactor(secrets) {
    const needles = secretSpellings(secrets);
    if (!needles.length) return value => value;
    const fullMatch = new RegExp(needles.map(value => RegExp.escape(value)).join('|'), 'g');
    let pending = '';
    return (text, done = false) => {
        let tail = pending + text;
        let safe = '';
        let end = 0;
        for (const match of tail.matchAll(fullMatch)) {
            safe += tail.slice(end, match.index) + '[redacted]';
            end = match.index + match[0].length;
        }
        tail = tail.slice(end);
        pending = '';
        if (!done) {
            for (let length = Math.min(tail.length, needles[0].length - 1); length > 0; length--) {
                const suffix = tail.slice(-length);
                if (!needles.some(secret => secret.startsWith(suffix))) continue;
                pending = suffix;
                tail = tail.slice(0, -length);
                break;
            }
        }
        return safe + tail;
    };
}

export function resolveGenerationSecrets(directories, secretRefs, { readSecret } = {}) {
    if (typeof readSecret !== 'function') {
        throw new MultihogStateError('A server secret reader is required.', 'PROVIDER_SECRET_READER_REQUIRED', 500);
    }
    const refs = asObject(secretRefs);
    const secrets = {};
    const missing = [];
    for (const [name, reference] of Object.entries(refs)) {
        const key = typeof reference === 'string' ? reference : reference?.key;
        const id = typeof reference === 'object' && reference ? reference.id : null;
        let value;
        try {
            value = key ? String(readSecret(directories, key, id) || '') : '';
        } catch {
            throw new MultihogStateError('The server secret authority is unavailable.', 'PROVIDER_SECRET_UNAVAILABLE', 503);
        }
        // Native Custom connections use the active key when one exists. A named key remains required.
        if (value) secrets[name] = value;
        else if (!(name === 'apiKey' && key === SECRET_KEYS.CUSTOM && !id)) missing.push(name);
    }
    if (missing.length) {
        throw new MultihogStateError('A referenced generation secret is missing on the server.',
            'PROVIDER_SECRET_MISSING', 409, { fields: missing });
    }
    return secrets;
}

export { composeNarratorMessages };

export function resolveProviderEndpoint(profile) {
    const snapshot = asObject(profile);
    const provider = String(snapshot.provider || '').trim().toLowerCase();
    const config = asObject(snapshot.config);
    const configured = String(config.endpoint || config.chatUrl || '').trim();
    if (configured) return configured;
    if (!provider || provider === 'unconfigured') {
        throw new MultihogStateError('Generation has no provider configured.', 'PROVIDER_UNCONFIGURED', 409);
    }
    const url = PROVIDER_CHAT_URLS[provider];
    if (url === undefined) {
        throw new MultihogStateError(`Unsupported generation provider: ${provider}.`, 'PROVIDER_UNSUPPORTED', 400);
    }
    if (!url) {
        throw new MultihogStateError('A custom provider requires an endpoint.', 'PROVIDER_ENDPOINT_REQUIRED', 400);
    }
    return url;
}

export function buildProviderRequest({ profile, secrets = {}, messages, tools = [], stream, responseFormat }) {
    const snapshot = asObject(profile);
    const config = asObject(snapshot.config);
    const url = resolveProviderEndpoint(snapshot);
    const model = String(config.model || '').trim();
    if (!model) throw new MultihogStateError('Generation profile is missing a model.', 'PROVIDER_MODEL_REQUIRED', 400);
    const apiKey = secrets.apiKey || secrets.key;
    const headers = {
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        'Content-Type': 'application/json',
        ...asObject(config.headers),
    };
    if (String(snapshot.provider || '').toLowerCase() === 'openrouter') {
        Object.assign(headers, OPENROUTER_HEADERS);
    }
    if (String(snapshot.provider || '').toLowerCase() !== 'custom'
        && !String(headers.Authorization || '').replace(/^Bearer\s+/i, '').trim()) {
        throw new MultihogStateError('Generation profile is missing an API key reference.', 'PROVIDER_SECRET_MISSING', 409);
    }
    const body = {
        model,
        messages,
        stream: stream == null ? config.stream !== false : Boolean(stream),
    };
    if (config.temperature != null) body.temperature = Number(config.temperature);
    if (config.max_tokens != null && Number.isFinite(Number(config.max_tokens)) && Number(config.max_tokens) > 0) {
        body.max_tokens = Math.min(Number(config.max_tokens), MAX_COMPLETION_TOKENS);
    }
    if (responseFormat) body.response_format = responseFormat;
    else if (config.response_format) body.response_format = config.response_format;
    if (config.provider) body.provider = config.provider;
    for (const key of ['presence_penalty', 'frequency_penalty', 'top_p', 'top_k', 'min_p', 'top_a', 'repetition_penalty']) {
        if (config[key] != null && Number.isFinite(Number(config[key]))) body[key] = Number(config[key]);
    }
    if (String(snapshot.provider || '').toLowerCase() === 'openrouter') {
        const reasoning = normalizeProviderReasoning(config.reasoning);
        body.reasoning = Object.keys(reasoning).length
            ? reasoning
            : { exclude: config.includeReasoning !== true };
    }
    const requestTools = tools.length ? tools : (Array.isArray(config.tools) ? config.tools : []);
    if (requestTools.length) body.tools = requestTools;
    if (body.stream && String(snapshot.provider || '').toLowerCase() === 'openai') body.stream_options = { include_usage: true };
    return {
        url,
        headers,
        body,
        publicRequest: {
            url,
            provider: snapshot.provider,
            model,
            stream: body.stream,
            messageCount: messages.length,
            toolCount: requestTools.length,
        },
    };
}

function collectToolCalls(existing, deltas) {
    const calls = existing.slice();
    for (const delta of deltas || []) {
        const index = Number.isInteger(delta.index) ? delta.index : calls.length;
        const current = calls[index] || { id: '', name: '', arguments: '' };
        if (delta.id) current.id = String(delta.id);
        if (delta.function?.name) current.name = String(delta.function.name);
        if (delta.function?.arguments) current.arguments += String(delta.function.arguments);
        calls[index] = current;
    }
    return calls;
}

export function extractCompletionText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map(extractCompletionText).join('');
    if (typeof content === 'object') {
        if (content.text != null) return String(content.text);
        if (content.content != null) return extractCompletionText(content.content);
    }
    return '';
}

function completionEvents(message, finishReason) {
    const events = [];
    const text = extractCompletionText(message?.content);
    const reasoning = String(message?.reasoning_content || message?.reasoning || '');
    if (text) events.push({ type: 'delta', text });
    if (reasoning) events.push({ type: 'reasoning', text: reasoning });
    for (const call of message?.tool_calls || []) {
        events.push({
            type: 'tool_call',
            id: String(call.id || ''),
            name: String(call.function?.name || call.name || ''),
            arguments: String(call.function?.arguments || call.arguments || ''),
        });
    }
    events.push({ type: 'done', finishReason: finishReason || 'stop' });
    return events;
}

function redactCompletionEvent(event, secrets) {
    return Object.fromEntries(Object.entries(event).map(([key, value]) => [key, key === 'type' ? value : redactSecrets(value, secrets)]));
}

function parseSseFrame(frame) {
    const data = frame.split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trim())
        .join('\n');
    if (!data) return null; // Comments and heartbeat events have no data.
    if (data === '[DONE]') return SSE_DONE;
    try { return JSON.parse(data); } catch {
        throw new MultihogStateError('Provider sent invalid stream data.', 'PROVIDER_STREAM_INVALID', 502);
    }
}

function verifyCompletionPayload(payload, secrets) {
    if (payload?.error) {
        throw new MultihogStateError(redactSecrets(String(payload.error.message || 'Provider rejected the request.'), secrets),
            'PROVIDER_DISPATCH_FAILED', 502);
    }
    if (payload?.choices?.[0]?.finish_reason === 'error') {
        throw new MultihogStateError('The provider reported that model generation failed.', 'PROVIDER_DISPATCH_FAILED', 502);
    }
}

async function* readSse(response, onActivity) {
    const stream = response.body;
    if (!stream) throw new MultihogStateError('Provider stream has no body.', 'PROVIDER_STREAM_INCOMPLETE', 502);
    // Native fetch yields Uint8Array, not Buffer. Keep decoder state across
    // chunks so a network boundary cannot corrupt a multibyte character.
    const decoder = new TextDecoder();
    let buffer = '';
    // Do not await ReadableStream tee cancellation: the telemetry branch may
    // still be reading a usage trailer after foreground completion.
    try {
        for await (const chunk of (stream.values?.({ preventCancel: true }) || stream)) {
            onActivity?.();
            buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
            const parts = buffer.split(/\r?\n\r?\n/);
            buffer = parts.pop() ?? '';
            for (const part of parts) {
                const payload = parseSseFrame(part);
                if (payload != null) yield payload;
                if (payload === SSE_DONE) return;
            }
        }
        // Some compatible endpoints omit the last blank line. Do not drop a valid
        // terminal frame, but never infer completion from transport EOF alone.
        buffer += decoder.decode();
        const payload = parseSseFrame(buffer);
        if (payload != null) yield payload;
    } finally {
        if (stream.cancel && !stream.locked) void stream.cancel().catch(() => {});
    }
}

function publicHeaders(headers) {
    const visible = {};
    for (const [name, value] of Object.entries(asObject(headers))) {
        visible[name] = SENSITIVE_HEADER_NAMES.includes(name.toLowerCase()) ? '[redacted]' : value;
    }
    return visible;
}

function redactedEndpoint(value) {
    try {
        const url = new URL(String(value || ''));
        if (url.username) url.username = '[redacted]';
        if (url.password) url.password = '[redacted]';
        for (const name of [...url.searchParams.keys()]) {
            if (/(?:key|secret|token|password|auth|signature)/i.test(name)) url.searchParams.set(name, '[redacted]');
        }
        return url.toString();
    } catch {
        return '[invalid endpoint]';
    }
}

/** Show request text and shape without credentials or inline media bytes. */
export function providerRequestTrace(request, prepared, secrets = {}) {
    const body = prepared?.body || {};
    const messages = body.messages?.map(message => Array.isArray(message.content) ? {
        ...message,
        content: message.content.map(part => {
            if (part?.type === 'input_audio') return { type: part.type, input_audio: { format: part.input_audio?.format, data: '[inline audio omitted]' } };
            const key = part?.type;
            if (['image_url', 'video_url'].includes(key) && String(part[key]?.url).startsWith('data:')) {
                return { ...part, [key]: { ...part[key], url: '[inline media omitted]' } };
            }
            return part;
        }),
    } : message);
    return redactSecrets({
        purpose: String(request?.purpose || 'generation'),
        runId: request?.runId || null,
        jobId: request?.jobId || null,
        url: redactedEndpoint(prepared?.url),
        provider: prepared?.publicRequest?.provider || null,
        model: prepared?.publicRequest?.model || null,
        body: messages ? { ...body, messages } : body,
    }, secrets);
}

function terminalText(text) {
    return text.replace(/\r\n/g, '\n').replace(/\p{Cc}/gu, character =>
        character === '\n' || character === '\t' ? character : `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function formatProviderRequestTrace(trace) {
    const { body: { messages, ...body }, ...metadata } = trace;
    const blocks = [color.cyan(`[Multihog Generation] ${terminalText(metadata.purpose)} provider request`),
        terminalText(JSON.stringify({ ...metadata, body }, null, 2))];
    for (const [index, message] of (messages || []).entries()) {
        const { role, content, ...fields } = message;
        const lines = [color.cyan(`--- Message ${index + 1} · ${terminalText(String(role ?? 'unknown'))} ---`)];
        if (Object.keys(fields).length) lines.push(terminalText(JSON.stringify(fields, null, 2)));
        if (Array.isArray(content)) {
            for (const part of content) {
                if (part?.type === 'text' && typeof part.text === 'string') {
                    const { type, text, ...options } = part;
                    if (Object.keys(options).length) lines.push(terminalText(JSON.stringify({ type, ...options }, null, 2)));
                    lines.push(color.green(terminalText(text)));
                } else lines.push(terminalText(JSON.stringify(part ?? null, null, 2)));
            }
        } else if (typeof content === 'string') {
            lines.push(color.green(terminalText(content)));
        } else if (content !== undefined) {
            lines.push(terminalText(JSON.stringify(content, null, 2)));
        }
        blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n');
}

function logProviderRequest(request, prepared, secrets, requestId) {
    const metadata = redactSecrets(`${request.purpose || 'generation'} provider request (${prepared.publicRequest.provider}/${prepared.body.model}, request ${requestId}, run ${request.runId || '-'}, job ${request.jobId || '-'})`, secrets);
    console.info(color.cyan(`[Multihog Generation] ${terminalText(metadata)}`));
    if (LOG_PROVIDER_REQUEST_BODIES) console.info(formatProviderRequestTrace(providerRequestTrace(request, prepared, secrets)));
}

function appendTraceText(current, next) {
    if (current.length > MAX_TRACE_SECTION) return current;
    return current + next.slice(0, MAX_TRACE_SECTION + 1 - current.length);
}

function formatTraceSection(label, value) {
    if (!value) return '';
    return `${label}\n${value.slice(0, MAX_TRACE_SECTION)}${value.length > MAX_TRACE_SECTION ? '\n[terminal output truncated]' : ''}`;
}

export function logNarratorToolResult({ runId, jobId, call, result, error, failed = false, secrets = {}, logProviderTraffic = LOG_PROVIDER_REQUESTS }) {
    if (!logProviderTraffic) return;
    const callArgs = typeof call?.arguments === 'string' ? call.arguments : JSON.stringify(call?.arguments ?? {});
    const callText = `${call?.name || 'unknown'} (${call?.id || 'no ID'})\n${callArgs}`;
    const resultText = error
        ? String(error?.message || error)
        : (typeof result === 'string' ? result : JSON.stringify(result ?? null));
    const status = error || failed ? 'failed' : 'ok';
    const header = `[Multihog Generation] narrator tool result (run ${runId || '-'}, job ${jobId || '-'}, status ${status})`;
    const body = [
        formatTraceSection('Tool call', callText),
        formatTraceSection(error ? 'Tool error' : 'Tool result', resultText),
    ].filter(Boolean).join('\n\n');
    const paint = error || failed ? color.red : color.yellow;
    console.info(paint(terminalText(redactSecrets(`${header}\n${body}`, secrets))));
}

async function* traceProviderResponse(events, request, requestId) {
    let reasoning = '';
    let content = '';
    let toolCalls = '';
    let finishReason;
    try {
        for await (const event of events) {
            if (event.type === 'reasoning') reasoning = appendTraceText(reasoning, event.text);
            if (event.type === 'delta') content = appendTraceText(content, event.text);
            if (event.type === 'tool_call') toolCalls = appendTraceText(toolCalls, `${event.name} (${event.id || 'no ID'})\n${event.arguments}\n`);
            if (event.type === 'done') finishReason = event.finishReason;
            yield event;
        }
    } finally {
        if (finishReason || reasoning || content || toolCalls) {
            const output = [
                formatTraceSection('Assistant reasoning', reasoning),
                formatTraceSection('Tool calls', toolCalls),
                formatTraceSection('Assistant text', content),
            ].filter(Boolean).join('\n\n');
            const result = `[Multihog Generation] ${request.purpose || 'generation'} provider response (request ${requestId}, job ${request.jobId || '-'}, finish ${finishReason || 'incomplete'})`;
            console.info(color.magenta(terminalText(`${result}\n${output || '(no assistant text or tool calls)'}`)));
        }
    }
}

/**
 * Normalized provider dispatcher. Secrets are resolved on the server and never
 * copied into the public request view, events, or thrown error details.
 */
export function createProviderDispatcher({
    directories,
    fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null,
    readSecret,
    logProviderTraffic = LOG_PROVIDER_REQUESTS,
} = {}) {
    const provider = {
        async* dispatch(request, requestId) {
            const profile = asObject(request.profile);
            const secrets = request.secrets || resolveGenerationSecrets(directories, profile.secretRefs, { readSecret });
            const prepared = buildProviderRequest({
                profile,
                secrets,
                messages: request.messages,
                tools: request.tools || [],
                stream: request.stream,
                responseFormat: request.responseFormat,
                purpose: request.purpose,
            });
            request.publicRequest = { ...prepared.publicRequest, headers: publicHeaders(prepared.headers) };
            if (logProviderTraffic) logProviderRequest(request, prepared, secrets, requestId);
            const sink = typeof request.onAccounting === 'function' ? request.onAccounting : null;
            if (sink) await sink({ phase: 'start', requestId, footprint: measureProviderRequest(prepared.body) });
            const record = result => {
                if (!sink) return;
                try {
                    Promise.resolve(sink({ phase: 'finish', requestId, ...result }))
                        .catch(() => console.warn('[Multihog] Provider accounting could not be recorded.'));
                } catch { console.warn('[Multihog] Provider accounting could not be recorded.'); }
            };
            let observation, usage = null, invalidUsage = false, completed = false;
            let idleTimer = null, hardTimer = null, touch = () => {};
            try {
                let response;
                try {
                    const streaming = prepared.body.stream !== false;
                    const controller = new AbortController();
                    const abortFor = message => () => controller.abort(new DOMException(message, 'TimeoutError'));
                    const arm = () => {
                        clearTimeout(idleTimer);
                        idleTimer = setTimeout(abortFor('The provider stopped sending data.'), streaming ? PROVIDER_STREAM_IDLE_MS : PROVIDER_TIMEOUT_MS);
                    };
                    arm();
                    if (streaming) {
                        touch = arm; // Any received bytes reset the idle deadline.
                        hardTimer = setTimeout(abortFor('The provider response exceeded the maximum duration.'), PROVIDER_STREAM_MAX_MS);
                    }
                    const signal = request.signal
                        ? AbortSignal.any([request.signal, controller.signal])
                        : controller.signal;
                    response = await fetchImpl(prepared.url, {
                        method: 'POST',
                        headers: prepared.headers,
                        body: JSON.stringify(prepared.body),
                        signal,
                    });
                } catch (error) {
                    throw new MultihogStateError(redactSecrets(error.message, secrets), 'PROVIDER_DISPATCH_FAILED', 502);
                }
                if (!response?.ok) {
                    const rawDetail = await response.text().catch(() => response.statusText);
                    const detail = redactSecrets(sanitizeProviderErrorBody(rawDetail, {
                        status: response.status,
                        statusText: response.statusText,
                        contentType: response.headers?.get?.('content-type') || '',
                    }), secrets);
                    throw new MultihogStateError(detail || `Provider returned HTTP ${response.status}.`,
                        'PROVIDER_DISPATCH_FAILED', 502, { status: response.status });
                }
                // Some upstreams ignore stream:true and answer with one JSON document.
                const jsonFallback = prepared.body.stream && /application\/json/i.test(response.headers?.get?.('content-type') || '');
                if (prepared.body.stream === false || jsonFallback) {
                    const body = await response.text().catch(error => {
                        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
                            throw new MultihogStateError('The provider did not send a complete response before the request was cancelled or timed out.', 'PROVIDER_RESPONSE_TIMEOUT', 504);
                        }
                        throw new MultihogStateError('The provider connection closed before its response could be read.', 'PROVIDER_RESPONSE_READ_FAILED', 502);
                    });
                    let payload;
                    try {
                        payload = JSON.parse(body);
                    } catch {
                        throw new MultihogStateError('Provider sent invalid completion data.', 'PROVIDER_RESPONSE_INVALID', 502);
                    }
                    verifyCompletionPayload(payload, secrets);
                    usage = normalizeProviderUsage(payload.usage);
                    invalidUsage = payload.usage != null && !usage;
                    if (!payload?.choices?.[0]?.message) {
                        throw new MultihogStateError('Provider response has no assistant message.', 'PROVIDER_RESPONSE_INVALID', 502);
                    }
                    const message = payload?.choices?.[0]?.message || {};
                    completed = true;
                    for (const event of completionEvents(message, payload?.choices?.[0]?.finish_reason)) yield redactCompletionEvent(event, secrets);
                    return;
                }
                let toolCalls = [];
                let streamedText = false;
                const redactText = createStreamRedactor(secrets);
                const redactReasoning = createStreamRedactor(secrets);
                function* finish(finishReason) {
                    const text = redactText('', true);
                    const reasoning = redactReasoning('', true);
                    if (text) yield { type: 'delta', text };
                    if (reasoning) yield { type: 'reasoning', text: reasoning };
                    for (const call of toolCalls.filter(item => item.name)) yield redactCompletionEvent({ type: 'tool_call', ...call }, secrets);
                    yield { type: 'done', finishReason: redactSecrets(finishReason, secrets) };
                }
                if (sink && response.body) observation = observeProviderUsage(response.body, record);
                for await (const payload of readSse(observation || response, touch)) {
                    if (payload === SSE_DONE) {
                        completed = true;
                        yield* finish('stop');
                        return;
                    }
                    verifyCompletionPayload(payload, secrets);
                    const delta = payload?.choices?.[0]?.delta || {};
                    const deltaText = extractCompletionText(delta.content);
                    if (deltaText) {
                        streamedText = true;
                        const text = redactText(deltaText);
                        if (text) yield { type: 'delta', text };
                    }
                    const nextReasoning = delta.reasoning_content || delta.reasoning;
                    if (nextReasoning) {
                        const text = redactReasoning(String(nextReasoning));
                        if (text) yield { type: 'reasoning', text };
                    }
                    if (delta.tool_calls?.length) {
                        toolCalls = collectToolCalls(toolCalls, delta.tool_calls);
                    }
                    const finishReason = payload?.choices?.[0]?.finish_reason;
                    if (finishReason) {
                        completed = true;
                        if (!streamedText) {
                            const messageText = extractCompletionText(payload?.choices?.[0]?.message?.content);
                            if (messageText) yield { type: 'delta', text: redactSecrets(messageText, secrets) };
                        }
                        yield* finish(finishReason);
                        return;
                    }
                }
                throw new MultihogStateError('Provider disconnected before completing the reply.', 'PROVIDER_STREAM_INCOMPLETE', 502);
            } catch (error) {
                if (logProviderTraffic && !request.signal?.aborted) {
                    const detail = error instanceof MultihogStateError ? `${error.code}: ${error.message}` : 'Unexpected provider error.';
                    console.warn(color.yellow(terminalText(`[Multihog Generation] Provider failed (request ${requestId})\n${redactSecrets(detail, secrets)}`)));
                }
                throw error;
            } finally {
                clearTimeout(idleTimer);
                clearTimeout(hardTimer);
                const outcome = completed ? 'completed' : request.signal?.aborted ? 'cancelled' : 'failed';
                if (observation) observation.finish(outcome);
                else record({ outcome, usage, usageStatus: usage ? 'reported' : invalidUsage ? 'invalid' : 'missing' });
            }
        },
    };
    return {
        directories,
        dispatch(request) {
            const requestId = crypto.randomUUID();
            const events = provider.dispatch(request, requestId);
            return logProviderTraffic ? traceProviderResponse(events, request, requestId) : events;
        },
    };
}

export { PROVIDER_CHAT_URLS };
