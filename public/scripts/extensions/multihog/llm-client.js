/**
 * llm-client.js — Multihog D&D Framework
 * Routes first-party utility LLM calls through durable server-owned jobs.
 * Keeps combat profile switching and connection discovery/test helpers local.
 */

import { getSettings } from './state-manager.js';
import { logTransaction } from './debug-viewer.js';
import { parseJsonWithColorRepair } from './memo-processor.js';
import { resolveUtilityGenerationProfile } from '../../generation-client.js';
import { getChatIdentity } from '../../chat-state-client.js';
import { runUtilityGeneration } from '../../multihog/utility-generation-client.js';

/** Sentinel used to restore literal {{user}} after a utility response. */
export const RT_USER_MACRO_SENTINEL = '__RT_USER_MACRO__';

function parseToolCallArguments(rawArguments) {
    if (typeof rawArguments !== 'string') {
        return { args: rawArguments ?? {}, argumentError: null };
    }
    const parsed = parseJsonWithColorRepair(rawArguments);
    return parsed.ok
        ? { args: parsed.value, argumentError: null }
        : { args: {}, argumentError: parsed.error };
}

/**
 * Restores {{user}} after an LLM call and rewrites any leaked persona/player names.
 * @param {string} text
 * @param {string[]} [names] Persona or player names to replace with {{user}}
 */
export function restoreUserMacro(text, names = []) {
    if (!text) return text;
    let out = String(text).split(RT_USER_MACRO_SENTINEL).join('{{user}}');
    const unique = [...new Set((names || []).map(n => String(n).trim()).filter(n => n.length >= 2))];
    unique.sort((a, b) => b.length - a.length);
    for (const name of unique) {
        const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`\\b${esc}'s\\b`, 'gi'), "{{user}}'s");
        out = out.replace(new RegExp(`\\b${esc}\\b`, 'g'), '{{user}}');
    }
    return out;
}

// ── Connection Profile Helpers ─────────────────────────────────────────────────

export async function checkConnectionProfilesActive() {
    const settings = SillyTavern.getContext().extensionSettings;
    return !settings?.disabledExtensions?.includes('connection-manager')
        && Array.isArray(settings?.connectionManager?.profiles);
}

export async function getConnectionProfiles() {
    if (!(await checkConnectionProfilesActive())) return [];
    return SillyTavern.getContext().extensionSettings.connectionManager.profiles.map(profile => profile.name);
}

export async function getCurrentCompletionPreset() {
    try {
        const { executeSlashCommandsWithOptions } = SillyTavern.getContext();
        if (typeof executeSlashCommandsWithOptions !== 'function') return null;
        const result = await executeSlashCommandsWithOptions('/preset');
        return result?.pipe?.trim() || null;
    } catch {
        return null;
    }
}

export async function setCompletionPreset(name) {
    if (!name) return;
    const { executeSlashCommandsWithOptions } = SillyTavern.getContext();
    await executeSlashCommandsWithOptions(`/preset "${name}"`);
}

// ── Combat Main-Profile Auto-Switch ────────────────────────────────────────────

const MAIN_PROFILE_NONE = '<None>';

/** @type {string|null} Profile name to restore when combat ends. */
let _combatBaselineProfileName = null;
/** @type {string|null} Preset name to restore when combat ends. */
let _combatBaselinePresetName = null;
/** @type {boolean} Whether the extension currently owns a combat profile override. */
let _combatProfileOverrideActive = false;
/** @type {Promise<void>|null} Serializes concurrent profile switches. */
let _combatProfileSwitchChain = null;

/** Returns true when the memo contains an active (non-empty, non-END_COMBAT) [COMBAT] block. */
export function isCombatActive(memo) {
    if (!memo) return false;
    const match = memo.match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
    if (!match) return false;
    const body = match[1].trim();
    return body.length > 0 && !/^END_COMBAT$/i.test(body);
}

function escapeSlashArg(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function getProfileNameById(profileId) {
    if (!profileId) return null;
    try {
        const ctx = SillyTavern.getContext();
        const service = ctx.ConnectionManagerRequestService;
        if (service?.getProfile) {
            return service.getProfile(profileId)?.name ?? null;
        }
        const profiles = ctx.extensionSettings?.connectionManager?.profiles || [];
        return profiles.find(p => p.id === profileId)?.name ?? null;
    } catch {
        return null;
    }
}

/** Returns the name of the currently active main ST connection profile, or null for None. */
export async function getCurrentMainProfileName() {
    if (!(await checkConnectionProfilesActive())) return null;
    const { executeSlashCommandsWithOptions } = SillyTavern.getContext();
    const result = await executeSlashCommandsWithOptions('/profile');
    const name = result?.pipe?.trim();
    if (!name || name === MAIN_PROFILE_NONE) return null;
    return name;
}

async function switchMainConnectionProfileByName(profileName) {
    if (!(await checkConnectionProfilesActive())) return;
    const { executeSlashCommandsWithOptions } = SillyTavern.getContext();
    const arg = profileName ? escapeSlashArg(profileName) : MAIN_PROFILE_NONE;
    await executeSlashCommandsWithOptions(`/profile "${arg}"`);
}

async function applyCombatOverrides(combatProfileName, combatPresetId) {
    await switchMainConnectionProfileByName(combatProfileName);
    if (combatPresetId) {
        await setCompletionPreset(combatPresetId);
    }
}

async function restoreCombatBaseline(baselineProfile, baselinePreset) {
    await switchMainConnectionProfileByName(baselineProfile);
    if (baselinePreset) {
        await setCompletionPreset(baselinePreset);
    }
}

function combatOverridesMatch(currentProfile, currentPreset, combatProfileName, combatPresetId) {
    if (currentProfile !== combatProfileName) return false;
    if (!combatPresetId) return true;
    return currentPreset === combatPresetId;
}

function runSerializedCombatSwitch(fn) {
    const run = async () => {
        if (_combatProfileSwitchChain) await _combatProfileSwitchChain.catch(() => { });
        await fn();
    };
    _combatProfileSwitchChain = run();
    return _combatProfileSwitchChain;
}

/** Restores the pre-combat main profile if the extension currently owns the override. */
export async function resetCombatProfileOverride(settings) {
    settings = settings || getSettings();
    if (!_combatProfileOverrideActive) return;

    const baseline = _combatBaselineProfileName;
    const baselinePreset = _combatBaselinePresetName;
    _combatProfileOverrideActive = false;
    _combatBaselineProfileName = null;
    _combatBaselinePresetName = null;

    await runSerializedCombatSwitch(async () => {
        try {
            await restoreCombatBaseline(baseline, baselinePreset);
            if (settings.debugMode) {
                console.log(`[RPG Tracker] Combat profile override reset → ${baseline ?? MAIN_PROFILE_NONE}${baselinePreset ? ` / preset: ${baselinePreset}` : ''}`);
            }
        } catch (e) {
            console.warn('[RPG Tracker] Failed to reset combat profile override:', e);
        }
    });
}

/**
 * Switches the main ST connection profile based on [COMBAT] presence in the memo.
 * Called after each narration generation (post State Tracker pass).
 * @param {string} memo
 * @param {ReturnType<import('./state-manager.js').getSettings>} [settings]
 */
export async function syncCombatProfile(memo, settings) {
    settings = settings || getSettings();

    if (!settings.combatProfileAutoSwitch || !settings.enabled || settings.paused) {
        await resetCombatProfileOverride(settings);
        return;
    }

    if (!(await checkConnectionProfilesActive())) return;

    const combatProfileId = settings.combatConnectionProfileId;
    if (!combatProfileId) return;

    const combatProfileName = getProfileNameById(combatProfileId);
    if (!combatProfileName) return;

    const combatPresetId = String(settings.combatCompletionPresetId || '').trim();
    const combatActive = isCombatActive(memo);

    await runSerializedCombatSwitch(async () => {
        try {
            const currentName = await getCurrentMainProfileName();
            const currentPreset = await getCurrentCompletionPreset();

            if (combatActive) {
                if (!_combatProfileOverrideActive) {
                    if (combatOverridesMatch(currentName, currentPreset, combatProfileName, combatPresetId)) return;
                    _combatBaselineProfileName = currentName;
                    _combatBaselinePresetName = currentPreset;
                    _combatProfileOverrideActive = true;
                    await applyCombatOverrides(combatProfileName, combatPresetId);
                    if (settings.debugMode) {
                        console.log(`[RPG Tracker] Combat profile activated: ${combatProfileName}${combatPresetId ? ` / preset: ${combatPresetId}` : ''} (baseline: ${_combatBaselineProfileName ?? MAIN_PROFILE_NONE}${_combatBaselinePresetName ? ` / ${_combatBaselinePresetName}` : ''})`);
                    }
                } else if (!combatOverridesMatch(currentName, currentPreset, combatProfileName, combatPresetId)) {
                    await applyCombatOverrides(combatProfileName, combatPresetId);
                    if (settings.debugMode) {
                        console.log(`[RPG Tracker] Re-applied combat profile: ${combatProfileName}${combatPresetId ? ` / preset: ${combatPresetId}` : ''}`);
                    }
                }
                return;
            }

            if (!_combatProfileOverrideActive) return;

            const baseline = _combatBaselineProfileName;
            const baselinePreset = _combatBaselinePresetName;
            _combatProfileOverrideActive = false;
            _combatBaselineProfileName = null;
            _combatBaselinePresetName = null;

            if (!combatOverridesMatch(currentName, currentPreset, baseline, baselinePreset || null)) {
                await restoreCombatBaseline(baseline, baselinePreset);
                if (settings.debugMode) {
                    console.log(`[RPG Tracker] Combat ended — restored profile: ${baseline ?? MAIN_PROFILE_NONE}${baselinePreset ? ` / preset: ${baselinePreset}` : ''}`);
                }
            }
        } catch (e) {
            console.warn('[RPG Tracker] Combat profile sync failed:', e);
        }
    });
}

// ── CORS Proxy Helpers ─────────────────────────────────────────────────────────

function proxiedUrl(url, useProxy = true) {
    if (!useProxy) return url;
    return `/proxy/${url}`;
}

function getProxyHeaders() {
    try {
        const ctx = SillyTavern.getContext();
        if (typeof ctx.getRequestHeaders === 'function') {
            return ctx.getRequestHeaders();
        }
    } catch (e) { /* fallback */ }
    return { 'Content-Type': 'application/json' };
}

export async function fetchOllamaModels(url) {
    if (!url) throw new Error('Ollama URL is not configured.');
    const baseUrl = url.replace(/\/+$/, '');
    const targetUrl = `${baseUrl}/api/tags`;
    let response;
    try {
        const proxyHeaders = getProxyHeaders();
        response = await fetch(proxiedUrl(targetUrl), { method: 'GET', headers: proxyHeaders });
        if (!response.ok && response.status === 404) {
            response = await fetch(targetUrl, { method: 'GET', headers: { 'Content-Type': 'application/json' } });
        }
    } catch (e) {
        response = await fetch(targetUrl, { method: 'GET', headers: { 'Content-Type': 'application/json' } });
    }
    if (!response.ok) {
        if (response.status === 401) throw new Error('Ollama returned 401 Unauthorized. Check that no authentication is required.');
        throw new Error(`Failed to fetch Ollama models (${response.status})`);
    }
    const data = await response.json();
    return data.models || [];
}

// ── OpenAI Compatible ──────────────────────────────────────────────────────────

export async function sendViaOpenAI(url, apiKey, model, systemPrompt, userPrompt, maxTokens, presetSettings = {}, signal = null, jsonSchema = null) {
    if (!url) throw new Error('OpenAI Compatible URL is not configured.');
    if (!model) throw new Error('OpenAI Compatible model name is not set.');

    const baseUrl = url.replace(/\/+$/, '');
    let endpoint = baseUrl;
    if (!endpoint.endsWith('/chat/completions')) {
        if (endpoint.endsWith('/v1')) endpoint += '/chat/completions';
        else if (!endpoint.includes('/chat/completions')) endpoint += '/v1/chat/completions';
    }

    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?/i.test(endpoint);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const requestBody = {
        model: model,
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
        temperature: presetSettings.temperature ?? presetSettings.temp ?? presetSettings.temp_openai ?? 0.1,
        top_p: presetSettings.top_p ?? presetSettings.top_p_openai ?? 1.0,
        frequency_penalty: presetSettings.frequency_penalty ?? presetSettings.freq_pen ?? presetSettings.freq_pen_openai ?? 0,
        presence_penalty: presetSettings.presence_penalty ?? presetSettings.presence_pen ?? presetSettings.pres_pen_openai ?? 0,
        stream: true,
    };
    if (maxTokens && maxTokens > 0) requestBody.max_tokens = maxTokens;
    if (jsonSchema?.value) {
        requestBody.response_format = {
            type: 'json_schema',
            json_schema: {
                name: jsonSchema.name || 'structured_response',
                description: jsonSchema.description,
                schema: jsonSchema.value,
                strict: jsonSchema.strict ?? false,
            },
        };
    }

    console.log(`[RPG Tracker] sendViaOpenAI — model: "${model}", url: "${endpoint}"`);
    if (Object.keys(presetSettings).length > 0) console.log(`[RPG Tracker] Applied Preset Data:`, presetSettings);
    console.log(`[RPG Tracker] Parameters — Temp: ${requestBody.temperature}, Top_P: ${requestBody.top_p}, Freq_Pen: ${requestBody.frequency_penalty}`);
    console.log(`[RPG Tracker] Prompts — System: "${systemPrompt.substring(0, 50)}...", User: "${userPrompt.substring(0, 50)}..."`);

    let response;
    if (isLocal) {
        try {
            const proxyHeaders = getProxyHeaders();
            const finalHeaders = { ...headers, ...proxyHeaders };
            response = await fetch(proxiedUrl(endpoint), { method: 'POST', headers: finalHeaders, body: JSON.stringify(requestBody), signal });
            if (!response.ok && response.status === 404) {
                throw new Error('Proxy 404');
            }
        } catch (e) {
            response = await fetch(endpoint, { method: 'POST', headers: headers, body: JSON.stringify(requestBody), credentials: 'omit', signal });
        }
    } else {
        response = await fetch(endpoint, { method: 'POST', headers: headers, body: JSON.stringify(requestBody), credentials: 'omit', signal });
    }

    if (!response.ok) {
        if (response.status === 401) throw new Error('OpenAI endpoint returned 401 Unauthorized. Check your API key.');
        throw new Error(`OpenAI request failed (${response.status})`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let fullContent = '';
    let buffer = '';

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed || !trimmed.startsWith('data:')) continue;
                const data = trimmed.slice(5).trim();
                if (data === '[DONE]') continue;
                try {
                    const parsed = JSON.parse(data);
                    const delta = parsed.choices?.[0]?.delta?.content;
                    if (delta) fullContent += delta;
                } catch (e) { }
            }
        }
    } finally { reader.releaseLock(); }

    if (!fullContent.trim()) throw new Error('OpenAI returned an empty response.');
    console.log(`[RPG Tracker] Response from OpenAI: "${fullContent.substring(0, 100)}..."`);
    return fullContent;
}

export async function fetchOpenAIModels(url, apiKey) {
    if (!url) throw new Error('OpenAI URL is not configured.');
    const baseUrl = url.replace(/\/+$/, '');
    let endpoint = baseUrl;
    if (!endpoint.endsWith('/models')) {
        if (endpoint.endsWith('/v1')) endpoint += '/models';
        else if (!endpoint.includes('/models')) endpoint += '/v1/models';
    }

    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?/i.test(endpoint);
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    if (isLocal) {
        try {
            const proxyHeaders = getProxyHeaders();
            const finalHeaders = { ...headers, ...proxyHeaders };
            const proxyResponse = await fetch(proxiedUrl(endpoint), { method: 'GET', headers: finalHeaders });
            if (proxyResponse.ok) {
                const data = await proxyResponse.json();
                return data.data || data.models || [];
            }
        } catch (e) { /* proxy network error, fall through */ }
    }

    try {
        const directResponse = await fetch(endpoint, {
            method: 'GET',
            headers: headers,
            credentials: 'omit',
        });
        if (directResponse.ok) {
            const data = await directResponse.json();
            return data.data || data.models || [];
        }
        if (directResponse.status === 401) {
            throw new Error('Endpoint returned 401 Unauthorized. Check your API key.');
        }
        throw new Error(`HTTP ${directResponse.status}`);
    } catch (e) {
        if (e.message.includes('401')) throw e;
        if (isLocal) {
            throw new Error(
                `Cannot reach ${endpoint} due to CORS restrictions.\n\n` +
                `Solutions:\n` +
                `1. Enable ST's CORS proxy: set "enableCorsProxy: true" in config.yaml and restart ST.\n` +
                `2. Or type the model name manually in the text box below.\n\n` +
                `(Original error: ${e.message})`
            );
        }
        throw e;
    }
}

export async function testOpenAIConnection(url, apiKey, model) {
    try {
        const result = await sendViaOpenAI(url, apiKey, model || 'test', 'You are a test assistant.', 'Respond with exactly: CONNECTION_OK', 100);
        return { success: true, message: `Connection successful! Response: "${result.substring(0, 100)}"` };
    } catch (error) {
        return { success: false, message: `Connection failed: ${error.message}` };
    }
}


// ── Primary dispatch ───────────────────────────────────────────────────────────

function utilityRequestIdentity(options = {}) {
    const identity = getChatIdentity();
    const scope = options.scope || (identity.state === 'loaded' && identity.chatId ? 'campaign' : 'global');
    return {
        scope,
        chatId: scope === 'campaign' ? identity.chatId : null,
        expectedChatRevision: scope === 'campaign' ? Number(identity.revision || 0) : null,
    };
}

function utilityCallerId(options = {}) {
    const source = String(options.callerId || options.debugSource || 'multihog-utility').trim().toLowerCase();
    return source.replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128) || 'multihog-utility';
}

/** Route one first-party utility request through the durable server worker. */
export async function sendStateRequest(settings, systemPrompt, userPrompt, signal = null, options = {}) {
    const context = SillyTavern.getContext();
    const headers = context.getRequestHeaders?.() || {};
    const callerId = utilityCallerId(options);
    const profile = await resolveUtilityGenerationProfile({ settings, context, headers, profileKey: callerId });
    const identity = utilityRequestIdentity(options);
    const preserveUserMacro = options.preserveUserMacro === true;
    const userMacroNames = Array.isArray(options.userMacroNames) ? options.userMacroNames : [];
    const purpose = String(options.debugSource || options.purpose || callerId).slice(0, 160);
    const run = await runUtilityGeneration({
        callerId,
        purpose,
        ...identity,
        profileId: profile.id,
        expectedProfileRevision: Number(profile.revision),
        messages: [
            { role: 'system', content: String(systemPrompt || '') },
            { role: 'user', content: String(userPrompt || '') },
        ],
        policy: {
            providerStreaming: options.stream !== false,
            structuredOutput: options.jsonSchema ? 'prefer' : 'none',
            jsonSchema: options.jsonSchema?.value || options.jsonSchema || null,
            schemaName: options.jsonSchema?.name || callerId,
            strictSchema: options.jsonSchema?.strict !== false,
        },
        signal,
        headers,
    });
    let text = String(run.output?.content || run.output?.reasoning || '');
    if (preserveUserMacro) text = restoreUserMacro(text, userMacroNames);
    logTransaction(options.debugSource || 'Utility', [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ], text);
    return text;
}

/** Route one multi-turn/tool utility request through the durable server worker. */
export async function sendAgentTurn(settings, messages, tools = null, signal = null, options = {}) {
    const context = SillyTavern.getContext();
    const headers = context.getRequestHeaders?.() || {};
    const callerId = utilityCallerId({ callerId: options.callerId || 'multihog-agent-turn', debugSource: options.debugSource });
    const profile = await resolveUtilityGenerationProfile({
        settings, context, headers, profileKey: callerId,
    });
    const identity = utilityRequestIdentity(options);
    const purpose = String(options.debugSource || options.purpose || callerId).slice(0, 160);
    const run = await runUtilityGeneration({
        callerId,
        purpose,
        ...identity,
        profileId: profile.id,
        expectedProfileRevision: Number(profile.revision),
        messages,
        tools: tools || [],
        policy: { providerStreaming: true, structuredOutput: 'none' },
        signal,
        headers,
    });
    const rawToolCall = run.output?.toolCall || null;
    const parsed = rawToolCall ? parseToolCallArguments(rawToolCall.rawArguments) : null;
    return {
        content: String(run.output?.content || ''),
        reasoning: run.output?.reasoning || null,
        toolCall: rawToolCall ? {
            name: rawToolCall.name,
            id: rawToolCall.id,
            rawArguments: rawToolCall.rawArguments,
            args: parsed.args,
            argumentError: parsed.argumentError,
        } : null,
    };
}

