/**
 * llm-client.js — Multihog D&D Framework
 * Routes first-party utility LLM calls through durable server-owned jobs.
 * Provider dispatch and credentials belong exclusively to the server.
 */

import { logTransaction } from './debug-viewer.js';
import { parseJsonWithColorRepair } from './memo-processor.js';
import { isCombatMemoActive, resolveUtilityGenerationProfile } from '../../generation-client.js';
import { getChatIdentity } from '../../chat-state-client.js';
import { runUtilityGeneration } from '../../multihog/utility-generation-client.js';

function parseToolCallArguments(rawArguments) {
    if (typeof rawArguments !== 'string') {
        return { args: rawArguments ?? {}, argumentError: null };
    }
    const parsed = parseJsonWithColorRepair(rawArguments);
    return parsed.ok
        ? { args: parsed.value, argumentError: null }
        : { args: {}, argumentError: parsed.error };
}

/** True when the memo contains an active [COMBAT] block. */
export const isCombatActive = isCombatMemoActive;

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
    const identity = utilityRequestIdentity(options);
    const profile = await resolveUtilityGenerationProfile({ settings, context, headers, profileKey: callerId });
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
            macroExpansion: 'literal',
            outputCleanup: options.outputCleanup || 'none',
            ...(options.templatePersonaNames ? { templatePersonaNames: options.templatePersonaNames } : {}),
            providerStreaming: options.stream !== false,
            structuredOutput: options.jsonSchema ? 'prefer' : 'none',
            jsonSchema: options.jsonSchema?.value || options.jsonSchema || null,
            schemaName: options.jsonSchema?.name || callerId,
            strictSchema: options.jsonSchema?.strict !== false,
        },
        signal,
        headers,
    });
    const text = String(run.output?.content || '');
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
    const identity = utilityRequestIdentity(options);
    const profile = await resolveUtilityGenerationProfile({
        settings, context, headers, profileKey: callerId,
    });
    const purpose = String(options.debugSource || options.purpose || callerId).slice(0, 160);
    const run = await runUtilityGeneration({
        callerId,
        purpose,
        ...identity,
        profileId: profile.id,
        expectedProfileRevision: Number(profile.revision),
        messages,
        tools: tools || [],
        policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true, structuredOutput: 'none' },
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

