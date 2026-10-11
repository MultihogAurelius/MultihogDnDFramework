import { commitControlRoomValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { getChatViewSignal } from '../chat-state-client.js';
import { LOCATION_MAPPING_SECTION_TAG } from '../extensions/multihog/src/state/section-enabled.js';

/** Each explicit toggle owns a captured campaign revision and retryable receipt. */
export function createLocationMappingControl({ capture = captureUtilityEditorContext, assert = assertUtilityEditorContext,
    write = commitControlRoomValues, getSignal = getChatViewSignal, newMutationId = () => crypto.randomUUID() } = {}) {
    let pending = null, inFlight = false;
    return {
        async set(enabled) {
            if (typeof enabled !== 'boolean' || inFlight) throw new Error('An explicit, non-overlapping mapping toggle is required.');
            if (pending?.signal?.aborted) pending = null;
            if (pending && pending.enabled !== enabled) throw new Error('Retry the pending mapping toggle or reload before changing it.');
            if (!pending) {
                const signal = getSignal(), context = capture({ globalFields: [] });
                if (!context.chat || !context.campaignView) throw new Error('Open a campaign before changing location mapping.');
                context.viewSignal = signal;
                pending = { enabled, context, signal, mutationId: newMutationId() };
            }
            if (pending.signal?.aborted) throw new Error('The reviewed mapping campaign changed. Reopen its control.');
            assert(pending.context);
            inFlight = true;
            const original = pending;
            try {
                const result = await write([{ type: 'section-enabled', key: `base:${LOCATION_MAPPING_SECTION_TAG}`, enabled }],
                    { context: original.context, mutationId: original.mutationId });
                pending = null;
                return { ...result, detached: result.detached || !!original.signal?.aborted };
            } catch (error) {
                if (original.signal?.aborted) { pending = null; error.detached = true; }
                throw error;
            } finally { inFlight = false; }
        },
    };
}
