import { publicPromptAccounting } from './prompt-accounting.js';
import { publicProviderAccounting } from './provider-accounting.js';

const TERMINAL_RUN_STATUSES = new Set(['finalized', 'failed', 'aborted', 'barrier_failed']);
const PREVIEW_FRAME_MS = 33;

export function isTerminalGenerationStatus(status) {
    return TERMINAL_RUN_STATUSES.has(String(status || ''));
}

/** Public run view for SSE snapshots and HTTP poll. Omits secret-bearing profile fields. */
export function publicGenerationRun(run, chatIdentity = null) {
    const snapshot = run && typeof run === 'object' ? run : {};
    const profile = snapshot.profile && typeof snapshot.profile === 'object' ? snapshot.profile : {};
    const rawDraft = snapshot.draft || null;
    const draftPayload = rawDraft?.payload;
    const cleanDraft = rawDraft && draftPayload && Object.hasOwn(draftPayload, 'interruptMessages')
        ? { ...rawDraft, payload: Object.fromEntries(Object.entries(draftPayload).filter(([key]) => key !== 'interruptMessages')) }
        : rawDraft;
    const interruptMessages = Array.isArray(snapshot.interruptMessages) && snapshot.interruptMessages.length
        ? snapshot.interruptMessages
        : Array.isArray(draftPayload?.interruptMessages) && draftPayload.interruptMessages.length
            ? draftPayload.interruptMessages : null;
    return {
        id: snapshot.id,
        chatId: snapshot.chatId,
        chatRevision: chatIdentity?.revision == null ? undefined : Number(chatIdentity.revision),
        loadToken: chatIdentity?.loadToken || undefined,
        status: snapshot.status,
        updatedAt: Number(snapshot.updatedAt || 0),
        ...(['swipe', 'continue', 'rebuild', 'manual'].includes(snapshot.mode) ? { mode: snapshot.mode } : {}),
        ...(snapshot.mode === 'manual' ? { agentKind: snapshot.promptSnapshot?.agentKind } : {}),
        userMessageId: snapshot.userMessageId,
        assistantMessageId: snapshot.assistantMessageId,
        selectedVariantId: snapshot.selectedVariantId,
        draftId: snapshot.draftId,
        draft: cleanDraft,
        ...(interruptMessages ? { interruptMessages } : {}),
        assistantMessage: snapshot.assistantMessage || null,
        error: snapshot.error || null,
        jobs: snapshot.jobs || [],
        ...(snapshot.activity?.length ? {
            activity: snapshot.activity.map(({ sequence, timestamp, jobId, attempt, source, stage }) => ({
                sequence, timestamp, jobId, attempt, source, stage,
            })),
        } : {}),
        inputRevisions: snapshot.inputRevisions || {},
        providerAccounting: publicProviderAccounting(snapshot.providerAccounting),
        ...(snapshot.promptSnapshot?.accounting ? {
            promptAccounting: publicPromptAccounting(snapshot.promptSnapshot.accounting),
        } : {}),
        profile: {
            id: profile.id || null,
            provider: profile.provider || '',
            config: { model: profile.config?.model || '' },
        },
    };
}

export function collectGenerationEventBatch(repository, runId, after = 0) {
    const run = repository.getGenerationRun(String(runId || ''));
    const cursor = Math.max(0, Number(after) || 0);
    const rows = repository.listEvents({ chatId: run.chatId, after: cursor, limit: 500 });
    const events = rows.filter(event => event.generationId === run.id || event.payload?.runId === run.id);
    return {
        run,
        events,
        cursor: rows.reduce((latest, event) => Math.max(latest, Number(event.sequence) || 0), cursor),
        terminal: isTerminalGenerationStatus(run.status),
    };
}

function writeEvent(response, event, data, id = null) {
    if (id != null) response.write(`id: ${id}\n`);
    response.write(`event: ${event}\n`);
    response.write(`data: ${JSON.stringify(data)}\n\n`);
    response.flush?.();
}

/**
 * Streams committed lifecycle rows and fresh run snapshots until the run enters
 * a terminal state or the browser disconnects. Reconnecting with Last-Event-ID
 * replays only rows after the acknowledged sequence.
 */
export function streamGenerationEvents(request, response, repository, runId, options = {}) {
    let cursor = Math.max(0, Number(request.get?.('Last-Event-ID') || request.query?.after || 0) || 0);
    let lastSnapshot = '';
    let closed = false;
    let polling = false;
    const pollIntervalMs = Math.max(50, Number(options.pollIntervalMs) || 500);
    const heartbeatMs = Math.max(1_000, Number(options.heartbeatMs) || 15_000);

    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders?.();
    response.write('retry: 1000\n\n');

    let pollTimer;
    let heartbeatTimer;
    let previewTimer;
    let lastPreviewPayload;
    const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(pollTimer);
        clearInterval(heartbeatTimer);
        clearInterval(previewTimer);
    };
    request.once?.('close', cleanup);

    const publishPreview = () => {
        if (closed || response.writableNeedDrain) return;
        const draft = options.readPreview();
        if (!draft || draft.payload === lastPreviewPayload) return;
        lastPreviewPayload = draft.payload;
        // Preview frames are display-only and do not advance the replay cursor.
        writeEvent(response, 'generation:preview', draft);
    };

    const poll = () => {
        if (closed || polling) return;
        polling = true;
        try {
            const batch = collectGenerationEventBatch(repository, runId, cursor);
            const chatIdentity = options.getChatIdentity?.(batch.run.chatId) || null;
            for (const event of batch.events) {
                const data = event.type === 'generation:finalized' && chatIdentity
                    ? { ...event, chatRevision: Number(chatIdentity.revision), loadToken: chatIdentity.loadToken }
                    : event;
                writeEvent(response, event.type, data, event.sequence);
            }
            cursor = batch.cursor;
            const publicRun = publicGenerationRun(batch.run, chatIdentity);
            const snapshot = JSON.stringify(publicRun);
            if (snapshot !== lastSnapshot) {
                writeEvent(response, 'generation:snapshot', publicRun);
                lastSnapshot = snapshot;
            }
            if (batch.terminal) {
                cleanup();
                response.end();
            }
        } catch (error) {
            cleanup();
            writeEvent(response, 'generation:error', { error: error.message, code: error.code || 'GENERATION_ERROR' });
            response.end();
        } finally {
            polling = false;
        }
    };

    poll();
    if (!closed) {
        if (options.readPreview) {
            publishPreview();
            previewTimer = setInterval(publishPreview, PREVIEW_FRAME_MS);
            previewTimer.unref?.();
        }
        pollTimer = setInterval(poll, pollIntervalMs);
        heartbeatTimer = setInterval(() => {
            if (!closed) {
                response.write(`: heartbeat ${Date.now()}\n\n`);
                response.flush?.();
            }
        }, heartbeatMs);
        pollTimer.unref?.();
        heartbeatTimer.unref?.();
    }
    return cleanup;
}
