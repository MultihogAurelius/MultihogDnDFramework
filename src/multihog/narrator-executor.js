import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { resolvePromptMedia } from './prompt-attachments.js';
import { commitNarratorTool, readNarratorToolResults } from './narrator-tool-store.js';
import { createNarratorDiceTools, DICE_TOOL_NAMES } from './dice-tools.js';
import { buildToolInvocationMessage, resolveToolDisplayName } from '../../public/scripts/multihog/tool-invocation-format.js';
import {
    composeNarratorMessages,
    logNarratorToolResult,
    redactSecrets,
    resolveGenerationSecrets,
    resolveProviderEndpoint,
} from './provider-dispatch.js';

const MAX_TOOL_ROUNDS = 8;
const NARRATOR_LEASE_MS = 5 * 60 * 1000;
const STREAM_CHECKPOINT_INTERVAL_MS = 500;
const STREAM_CHECKPOINT_MAX_PENDING_BYTES = 2 * 1024;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function speakerName(run) {
    const config = asObject(run.profile?.config);
    if (run.promptSnapshot?.groupSpeaker) return run.promptSnapshot.groupSpeaker.character.name;
    if (run.promptSnapshot?.groupVariantName) return run.promptSnapshot.groupVariantName;
    return String(config.characterName || config.name || run.promptSnapshot?.character?.name || 'Narrator');
}

function currentDraft(chats, run) {
    const chat = chats.getChat(run.chatId);
    return (chat.drafts || []).find(draft => draft.draftId === run.draftId) || null;
}

function assistantPayload(run, draftPayload) {
    const payload = asObject(draftPayload);
    return {
        ...payload,
        name: payload.name || speakerName(run),
        is_user: false,
        is_system: false,
        send_date: payload.send_date ?? run.createdAt,
        gen_finished: Date.now(),
        mes: String(payload.mes || ''),
        extra: asObject(payload.extra),
    };
}

function parseToolArguments(raw) {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch { return { raw: String(raw) }; }
}

function appendToolMessages(messages, call, result) {
    return [
        ...messages,
        {
            role: 'assistant',
            content: call.assistantContent || '',
            tool_calls: [{
                id: call.id || call.name,
                type: 'function',
                function: { name: call.name, arguments: typeof call.arguments === 'string'
                    ? call.arguments : JSON.stringify(call.arguments || {}) },
            }],
        },
        { role: 'tool', tool_call_id: call.id || call.name, content: typeof result === 'string' ? result : JSON.stringify(result) },
    ];
}

function toInvocation({ call, result, error = false, reasoning = null, promptSnapshot = null }) {
    const rawParameters = call.arguments === undefined
        ? '{}'
        : typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments);
    const rawResult = result === undefined || result === null
        ? ''
        : typeof result === 'string' ? result : JSON.stringify(result);
    return {
        id: call.id,
        displayName: resolveToolDisplayName(call.name, promptSnapshot),
        name: call.name,
        parameters: rawParameters,
        result: rawResult,
        error: Boolean(error),
        signature: call.signature || null,
        reasoning: reasoning || null,
    };
}

function buildIntermediaryMessage({ run, avatar, content, reasoning, reasoningDuration, genStarted, api, model }) {
    if (run.mode === 'continue') return null;
    const text = String(content || '');
    const thought = String(reasoning || '');
    if ((text === '' || text === '...') && !thought) return null;
    return {
        message_id: crypto.randomUUID(),
        ...(avatar ? { original_avatar: avatar, force_avatar: '/thumbnail?type=avatar&file=' + encodeURIComponent(avatar) } : {}),
        name: speakerName(run),
        is_user: false,
        is_system: false,
        send_date: run.createdAt,
        gen_started: genStarted,
        gen_finished: Date.now(),
        mes: text,
        extra: {
            ...(thought ? {
                reasoning: thought,
                reasoning_type: 'model',
                reasoning_duration: reasoningDuration,
            } : {}),
            ...(api ? { api } : {}),
            ...(model ? { model } : {}),
            is_tool_intermediary: true,
            tool_intermediary_for: run.assistantMessageId,
            source_run_id: run.id,
        },
    };
}

function roundInterruptMessages({ run, avatar, content, reasoning, reasoningDuration, genStarted, invocations, api, model }) {
    const intermediary = buildIntermediaryMessage({ run, avatar, content, reasoning, reasoningDuration, genStarted, api, model });
    const drawer = buildToolInvocationMessage(invocations, {
        api,
        model,
        sendDate: Date.now(),
        sourceRunId: run.id,
        messageId: crypto.randomUUID(),
    });
    return [...(intermediary ? [intermediary] : []), drawer];
}

/**
 * Runs a claimed Narrator job: resolve secrets, dispatch the provider, persist
 * each stream chunk to chat_stream_drafts before it is visible, execute
 * first-party tools server-side, and promote the draft when the reply is complete.
 */
export async function executeNarratorJob({
    repository,
    chats,
    lore,
    job,
    provider,
    directories,
    tools = {},
    testHooks = {},
    readSecret,
    signal,
}) {
    signal?.throwIfAborted();
    const run = repository.getGenerationRun(job.runId);
    if (run.status === 'aborted') return { status: 'aborted' };
    if (!run.promptSnapshot || run.promptSnapshot.status === 'pending' || !run.promptSnapshot.checksum) {
        throw new MultihogStateError('Narrator jobs require a committed prompt snapshot.', 'PROMPT_SNAPSHOT_REQUIRED', 409);
    }
    if (!run.draftId) {
        throw new MultihogStateError('Narrator jobs require a durable stream draft.', 'DRAFT_NOT_FOUND', 404);
    }
    resolveProviderEndpoint(run.profile);
    const secrets = resolveGenerationSecrets(directories, run.profile?.secretRefs, { readSecret });
    const invoke = (name) => testHooks[name]?.();

    let draft = currentDraft(chats, run);
    if (!draft) {
        if (repository.getGenerationRun(run.id).status === 'aborted') return { status: 'aborted' };
        throw new MultihogStateError('Narrator jobs require a durable stream draft.', 'DRAFT_NOT_FOUND', 404);
    }
    const api = String(run.profile?.provider || '');
    const model = String(run.profile?.config?.model || '');
    const avatar = run.promptSnapshot.groupSpeaker?.avatar;
    const interruptMessages = Array.isArray(draft.payload?.interruptMessages)
        ? structuredClone(draft.payload.interruptMessages)
        : [];
    const seenInvocationIds = new Set(interruptMessages.flatMap(msg =>
        Array.isArray(msg?.extra?.tool_invocations) ? msg.extra.tool_invocations.map(item => item.id) : []));
    let dirtyInterrupts = false;

    let messages = composeNarratorMessages(run.promptSnapshot, {
        resolveMedia: references => resolvePromptMedia(directories.root, references),
    });
    const missingStoredInvocations = [];
    for (const stored of readNarratorToolResults(repository.database, run.id)) {
        messages = appendToolMessages(messages, stored.call, stored.result);
        if (!seenInvocationIds.has(stored.call.id)) {
            missingStoredInvocations.push(toInvocation({
                call: stored.call,
                result: stored.result,
                promptSnapshot: run.promptSnapshot,
            }));
            seenInvocationIds.add(stored.call.id);
        }
    }
    if (missingStoredInvocations.length) {
        interruptMessages.push(buildToolInvocationMessage(missingStoredInvocations, {
            api,
            model,
            sendDate: Date.now(),
            sourceRunId: run.id,
            messageId: crypto.randomUUID(),
        }));
        dirtyInterrupts = true;
    }
    if (job.payload?.clientToolResult && job.payload?.clientToolCall) {
        logNarratorToolResult({ runId: run.id, jobId: job.id, call: job.payload.clientToolCall, result: job.payload.clientToolResult, secrets });
        messages = appendToolMessages(messages, job.payload.clientToolCall, job.payload.clientToolResult);
        if (!seenInvocationIds.has(job.payload.clientToolCall.id)) {
            const clientCall = job.payload.clientToolCall;
            const invocation = toInvocation({
                call: clientCall,
                result: job.payload.clientToolResult,
                reasoning: clientCall.reasoning || null,
                promptSnapshot: run.promptSnapshot,
            });
            interruptMessages.push(...roundInterruptMessages({
                run,
                avatar,
                content: clientCall.assistantContent || '',
                reasoning: clientCall.reasoning || '',
                reasoningDuration: Number(clientCall.reasoningDuration) || 0,
                genStarted: Number(draft.payload?.gen_started) || run.createdAt,
                invocations: [invocation],
                api,
                model,
            }));
            seenInvocationIds.add(clientCall.id);
            dirtyInterrupts = true;
        }
    }
    const activeTools = { ...tools };
    for (const name of DICE_TOOL_NAMES) delete activeTools[name];
    Object.assign(activeTools, createNarratorDiceTools(run.promptSnapshot));
    const registeredTools = Object.entries(activeTools).map(([name, spec]) => spec.definition || ({
        type: 'function',
        function: { name, description: spec.description || name, parameters: spec.parameters || { type: 'object', properties: {} } },
    }));

    const continuation = run.mode === 'continue'
        ? run.promptSnapshot.chat.messages.find(message => message.id === run.promptSnapshot.targetMessageId)?.payload : null;
    if (run.mode === 'continue' && !continuation) {
        throw new MultihogStateError('The frozen continuation target is missing.', 'INVALID_GENERATION_TARGET', 409);
    }
    const baseRoundPayload = (genStarted = Date.now()) => {
        const next = {
            ...(run.mode === 'continue' ? asObject(continuation) : {}),
            ...(avatar ? { original_avatar: avatar, force_avatar: '/thumbnail?type=avatar&file=' + encodeURIComponent(avatar) } : {}),
            name: speakerName(run),
            is_user: false,
            is_system: false,
            send_date: run.createdAt,
            gen_started: genStarted,
            mes: continuation ? String(run.promptSnapshot.continuationPrefix ?? continuation.mes ?? '') : '',
            extra: run.mode === 'continue' ? { ...asObject(continuation?.extra) } : {},
            ...(interruptMessages.length ? { interruptMessages: interruptMessages.slice() } : {}),
        };
        delete next.extra.tokenProbabilities;
        return next;
    };
    let payload = baseRoundPayload(Date.now());
    let streamed = false;
    let emittedStreamingEvent = false;
    let pendingBytes = 0;
    let lastCheckpointAt = Date.now();
    const continuationPrefix = payload.mes;
    delete payload.extra.tokenProbabilities;
    let tokenProbabilities = [];
    let probabilityBytes = 0;

    const persist = async (nextPayload) => {
        signal?.throwIfAborted();
        invoke('beforeCheckpoint');
        const expectedDraftRevision = Number(draft.revision);
        const result = chats.checkpointStream({
            draftId: run.draftId,
            expectedDraftRevision,
            mutationId: `narrator-checkpoint:${run.draftId}:${expectedDraftRevision}`,
            payload: nextPayload,
        });
        draft = { ...draft, revision: result.draftRevision, payload: nextPayload };
        payload = nextPayload;
        invoke('afterCheckpoint');
        repository.renewJobLease({ jobId: job.id, leaseToken: job.leaseToken, leaseMs: NARRATOR_LEASE_MS });
        if (!emittedStreamingEvent) {
            repository.recordGenerationEvent({
                runId: run.id,
                type: 'generation:streaming',
                mutationId: `narrator-streaming:${run.id}:${result.draftRevision}`,
                payload: { draftId: run.draftId, draftRevision: result.draftRevision },
            });
            emittedStreamingEvent = true;
        }
        pendingBytes = 0;
        lastCheckpointAt = Date.now();
        // SQLite writes and a provider body can both complete on the same microtask
        // turn. Yield after each durable batch so SSE/polling timers can publish it.
        await new Promise(resolve => setImmediate(resolve));
        return result;
    };

    const flushPending = async (force = false) => {
        if (!pendingBytes) return null;
        if (!force && pendingBytes < STREAM_CHECKPOINT_MAX_PENDING_BYTES
            && Date.now() - lastCheckpointAt < STREAM_CHECKPOINT_INTERVAL_MS) return null;
        return persist(payload);
    };

    if (dirtyInterrupts) {
        await persist(payload);
    }

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        const latest = repository.getGenerationRun(run.id);
        if (latest.status === 'aborted') return { status: 'aborted' };
        invoke('beforeDispatch');
        const request = {
            purpose: 'narrator',
            runId: run.id,
            jobId: job.id,
            profile: run.profile,
            secrets,
            messages,
            tools: registeredTools,
            signal,
        };
        const pendingTools = [];
        let assistantContent = '';
        let roundReasoning = '';
        let roundReasoningStart = null;
        let roundReasoningEnd = null;
        let finishReason;
        try {
            for await (const event of provider.dispatch(request)) {
                if (repository.getGenerationRun(run.id).status === 'aborted') return { status: 'aborted' };
                if (event.type === 'delta' && event.text) {
                    assistantContent += event.text;
                    streamed ||= /\S/.test(event.text);
                    payload = { ...payload, mes: `${payload.mes || ''}${event.text}` };
                    pendingBytes += Buffer.byteLength(String(event.text));
                    await flushPending();
                } else if (event.type === 'reasoning' && event.text) {
                    if (roundReasoningStart === null) roundReasoningStart = Date.now();
                    roundReasoningEnd = Date.now();
                    roundReasoning += event.text;
                    payload = {
                        ...payload,
                        extra: {
                            ...asObject(payload.extra),
                            reasoning: `${payload.extra?.reasoning || ''}${event.text}`,
                            reasoning_type: 'model',
                            reasoning_duration: Math.max(0, roundReasoningEnd - roundReasoningStart),
                        },
                    };
                    pendingBytes += Buffer.byteLength(String(event.text));
                    await flushPending();
                } else if (event.type === 'token_probabilities' && tokenProbabilities) {
                    probabilityBytes += Buffer.byteLength(JSON.stringify(event.tokens));
                    if (probabilityBytes > 256 * 1024 || tokenProbabilities.length + event.tokens.length > 4096) {
                        tokenProbabilities = null;
                    } else {
                        tokenProbabilities.push(...event.tokens);
                    }
                } else if (event.type === 'tool_call' && event.name) {
                    pendingTools.push(event);
                } else if (event.type === 'done') {
                    finishReason = event.finishReason;
                }
            }
        } catch (error) {
            if (error.code && error.code !== 'PROVIDER_DISPATCH_FAILED') throw error;
            if (String(error.message || '').startsWith('injected')) throw error;
            throw new MultihogStateError(
                redactSecrets(error.message, secrets),
                error.code || 'PROVIDER_DISPATCH_FAILED',
                error.status || 502,
                redactSecrets(error.details, secrets),
            );
        }
        await flushPending(true);

        if (!pendingTools.length) {
            if (!streamed && finishReason === 'length') {
                throw new MultihogStateError('The Narrator reached its output token limit before writing a reply. Increase the response limit or lower reasoning effort, then start a new turn.',
                    'NARRATOR_OUTPUT_LIMIT', 422);
            }
            break;
        }
        if (round === MAX_TOOL_ROUNDS) {
            throw new MultihogStateError('Narrator exceeded its tool-turn limit.', 'NARRATOR_TOOL_LIMIT', 502);
        }

        const roundReasoningDuration = roundReasoningStart === null ? 0 : Math.max(0, roundReasoningEnd - roundReasoningStart);
        const roundInvocations = [];
        for (const [toolIndex, pending] of pendingTools.entries()) {
            const call = { ...pending, id: pending.id || `${run.id}:${round}:${toolIndex}`, assistantContent };
            const handler = activeTools[call.name];
            if (!handler && DICE_TOOL_NAMES.includes(call.name)) {
                throw new MultihogStateError('This dice tool is unavailable in the committed prompt.', 'DICE_TOOL_UNAVAILABLE', 409);
            }
            if (!handler || typeof handler.execute !== 'function') {
                if (roundInvocations.length) {
                    interruptMessages.push(...roundInterruptMessages({
                        run,
                        avatar,
                        content: assistantContent,
                        reasoning: roundReasoning,
                        reasoningDuration: roundReasoningDuration,
                        genStarted: payload.gen_started,
                        invocations: roundInvocations,
                        api,
                        model,
                    }));
                    payload = baseRoundPayload(Date.now());
                    await persist(payload);
                }
                return repository.pauseForClientTool({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    toolCall: {
                        id: call.id,
                        name: call.name,
                        arguments: parseToolArguments(call.arguments),
                        ...(roundInvocations.length ? {} : {
                            assistantContent,
                            ...(roundReasoning ? { reasoning: roundReasoning, reasoningDuration: roundReasoningDuration } : {}),
                        }),
                        ...(call.signature ? { signature: call.signature } : {}),
                    },
                });
            }
            const source = call.name === 'CreateAreaMap' ? 'map-architect'
                : DICE_TOOL_NAMES.includes(call.name) ? 'dice' : 'narrator-tool';
            const reportProgress = stage => repository.recordGenerationActivity({ job, source, stage });
            reportProgress('tool-start');
            try {
                const returned = await handler.execute(parseToolArguments(call.arguments), {
                    run, job, chats, repository, lore, provider, directories, readSecret, signal, toolCall: call, reportProgress,
                });
                signal?.throwIfAborted();
                const result = commitNarratorTool(repository, { job, call, lore, renderResult: () => returned });
                signal?.throwIfAborted();
                const mapFailed = source === 'map-architect' && /^\[MAP_ARCHITECT_(?:ATTACHMENT_)?ERROR\b/.test(result);
                logNarratorToolResult({ runId: run.id, jobId: job.id, call, result, failed: mapFailed, secrets });
                reportProgress(mapFailed ? 'tool-failed' : 'tool-finished');
                messages = appendToolMessages(messages, call, result);
                roundInvocations.push(toInvocation({
                    call,
                    result,
                    error: mapFailed,
                    reasoning: roundReasoning,
                    promptSnapshot: run.promptSnapshot,
                }));
                seenInvocationIds.add(call.id);
            } catch (error) {
                logNarratorToolResult({ runId: run.id, jobId: job.id, call, error, secrets });
                if (!signal?.aborted) reportProgress('tool-failed');
                throw error;
            }
        }
        if (roundInvocations.length) {
            interruptMessages.push(...roundInterruptMessages({
                run,
                avatar,
                content: assistantContent,
                reasoning: roundReasoning,
                reasoningDuration: roundReasoningDuration,
                genStarted: payload.gen_started,
                invocations: roundInvocations,
                api,
                model,
            }));
            payload = baseRoundPayload(Date.now());
            streamed = false;
            tokenProbabilities = [];
            probabilityBytes = 0;
            await persist(payload);
        }
    }

    if (!streamed) {
        throw new MultihogStateError('The Narrator provider returned no assistant text.', 'NARRATOR_EMPTY_RESPONSE', 502);
    }
    const { interruptMessages: finalInterrupts = [], ...finalDraftPayload } = payload;
    if (Number(draft.revision) === 1 && !Object.keys(asObject(draft.payload)).length) {
        await persist(payload);
    }
    invoke('beforeFinalize');
    signal?.throwIfAborted();
    if (tokenProbabilities?.length
        && continuationPrefix + tokenProbabilities.map(entry => entry.token).join('') === finalDraftPayload.mes) {
        finalDraftPayload.extra.tokenProbabilities = { messageLogprobs: tokenProbabilities, continueFrom: continuationPrefix };
    }
    const finalized = chats.finalizeGeneration({
        runId: run.id,
        jobId: job.id,
        leaseToken: job.leaseToken,
        mutationId: `narrator-finalize:${run.id}:${job.id}`,
        payload: assistantPayload(run, finalDraftPayload),
        interruptMessages: finalInterrupts,
    });
    return { status: 'finalized', ...finalized };
}

export {
    MAX_TOOL_ROUNDS,
    NARRATOR_LEASE_MS,
    STREAM_CHECKPOINT_INTERVAL_MS,
    STREAM_CHECKPOINT_MAX_PENDING_BYTES,
};
