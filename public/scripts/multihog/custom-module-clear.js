import { generateUuid } from './uuid.js';
import { readStateComponent, clearCustomModuleValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { getChatViewSignal } from '../chat-state-client.js';

/** Explicit destructive review captures UUIDs/revisions, never memo or catalog write snapshots. */
export function inspectCustomModuleClear({ read = readStateComponent, capture = captureUtilityEditorContext,
    assert = assertUtilityEditorContext, write = clearCustomModuleValues, signal = getChatViewSignal(),
    newMutationId = generateUuid } = {}) {
    const context = capture({ read, globalFields: ['trackerModuleDatabase'], tracker: true });
    context.viewSignal = signal;
    if (!context.chat || !context.trackerView) throw new Error('Open a campaign before clearing custom modules and its tracker data.');
    const ids = (context.globalView.value.trackerModuleDatabase || []).map(row => row.id);
    if (ids.length > 1000 || new Set(ids).size !== ids.length
        || ids.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
        throw new Error('Every reviewed module must have a unique immutable UUID.');
    }
    let inFlight = false, completed = false, mutationId;
    return {
        count: ids.length,
        async submit() {
            if (inFlight || completed || signal?.aborted) throw new Error('The module deletion review is no longer writable.');
            assert(context, { read });
            if (!ids.length) return { count: 0 };
            mutationId ||= newMutationId(); inFlight = true;
            try {
                const result = await write([...ids], { context, mutationId });
                completed = true;
                return { ...result, count: ids.length, detached: result.detached || !!signal?.aborted };
            } finally { inFlight = false; }
        },
    };
}
