import { generateUuid } from './uuid.js';
import { readStateComponent, commitCustomModuleValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { getChatViewSignal } from '../chat-state-client.js';

/** An editor owns one inspected UUID and one retryable intent, never a mutable catalog array. */
export function createCustomModuleEditor(moduleId = null, {
    read = readStateComponent, capture = captureUtilityEditorContext, assert = assertUtilityEditorContext,
    write = commitCustomModuleValues, signal = getChatViewSignal(), newMutationId = generateUuid,
} = {}) {
    const context = capture({ read, globalFields: ['trackerModuleDatabase', 'customFields'] });
    context.viewSignal = signal;
    const catalog = context.globalView.value.trackerModuleDatabase || [];
    const matches = moduleId === null ? [] : catalog.filter(row => row.id === moduleId);
    if (moduleId !== null && matches.length !== 1) throw new Error('The inspected module UUID is unavailable. Reopen its editor.');
    const field = matches[0] ? structuredClone(matches[0]) : null;
    let inFlight = false, completed = false, pending = null;
    return {
        field,
        async submit(operation) {
            if (inFlight || completed || signal?.aborted) throw new Error('The module editor is no longer writable.');
            assert(context, { read });
            const captured = structuredClone(operation);
            if (moduleId === null ? captured.type !== 'create' : captured.moduleId !== moduleId || captured.type === 'create') {
                throw new Error('The operation must target the inspected module UUID.');
            }
            const fingerprint = JSON.stringify(captured);
            if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the original pending module change or reload before changing it.');
            pending ||= { fingerprint, operation: captured, mutationId: newMutationId() };
            inFlight = true;
            try {
                const result = await write([pending.operation], { context, mutationId: pending.mutationId });
                completed = true;
                return { ...result, detached: result.detached || !!signal?.aborted };
            } finally { inFlight = false; }
        },
    };
}
