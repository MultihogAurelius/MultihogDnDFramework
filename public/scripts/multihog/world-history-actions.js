import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { inspectCampaignWorldHistory, purgeCampaignWorldHistory } from '../extensions/multihog/src/state/sqlite-state-store.js';

/** Bind inspection, confirmation and acknowledgement to one immutable chat view. */
export function captureWorldHistoryPurge({ getIdentity = getChatIdentity, getViewSignal = getChatViewSignal,
    inspect = inspectCampaignWorldHistory, commit = purgeCampaignWorldHistory,
    mutationId = generateUuid(), skeletonOnly = false } = {}) {
    const chatId = getIdentity().chatId;
    const signal = getViewSignal();
    const isCurrent = () => Boolean(chatId) && !signal.aborted && getIdentity().chatId === chatId;
    const detached = () => ({ ok: false, detached: true });
    let inspected;
    return {
        isCurrent,
        async inspect() {
            if (!isCurrent()) return detached();
            const result = await inspect({ chatId, includeSkeleton: true, ...(skeletonOnly ? { skeletonOnly } : {}) });
            if (!isCurrent()) return detached();
            inspected = structuredClone(result);
            return structuredClone(inspected);
        },
        async purge() {
            if (!isCurrent()) return detached();
            if (!inspected || inspected.chatId !== chatId) throw new Error('Inspect this campaign before confirming a purge.');
            const result = await commit(structuredClone(inspected), { mutationId });
            return isCurrent() && !result.detached ? result : detached();
        },
    };
}
