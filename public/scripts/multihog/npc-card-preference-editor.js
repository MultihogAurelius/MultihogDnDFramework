import { generateUuid } from './uuid.js';
import { appStateClient } from '../app-state-client.js';
import { getChatViewSignal } from '../chat-state-client.js';
import { flushStateSaves, commitNpcCardPreferenceValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { NPC_CARD_FIELDS, validateNpcCardChanges } from './npc-card-preferences.js';

export async function createNpcCardPreferenceEditor({ flush = flushStateSaves, capture = captureUtilityEditorContext,
    assert = assertUtilityEditorContext, signal = getChatViewSignal(), write = commitNpcCardPreferenceValues,
    inspect = async chatId => {
        const response = await appStateClient.post('/api/multihog/npc-card/preferences/inspect', { chatId });
        const result = await response.json(); if (!response.ok) throw new Error(result.error || 'NPC preferences could not be loaded.'); return result;
    }, mutationId = generateUuid,
} = {}) {
    await flush(); if (signal.aborted) throw new Error('The NPC/card settings view changed.');
    const context = capture({ globalFields: [], tracker: true }); context.viewSignal = signal;
    if (!context.chat || !context.trackerView) throw new Error('Load a campaign before editing NPC/card preferences.');
    const view = await inspect(context.chat.chatId); assert(context);
    if (view.chatId !== context.chat.chatId || view.chatRevision !== context.chat.revision
        || view.revisions?.['global-config'] !== context.globalView.revision || view.revisions?.['campaign-config'] !== context.campaignView.revision
        || view.revisions?.tracker !== context.trackerView.revision || NPC_CARD_FIELDS.some(key => !Object.hasOwn(view.preferences || {}, key))) {
        throw new Error('The inspected NPC/card preference revisions changed. Reload before editing.');
    }
    validateNpcCardChanges(view.preferences);
    let pending = null, inFlight = false, completed = false;
    const isCurrent = () => { if (signal.aborted) return false; try { assert(context); return true; } catch { return false; } };
    return { preferences: Object.freeze({ ...view.preferences }), isCurrent,
        get pending() { return pending?.values || null; },
        async save(values) {
            if (inFlight || completed || !isCurrent()) throw new Error('The inspected NPC/card editor changed. Reopen it.');
            validateNpcCardChanges(values);
            const fingerprint = JSON.stringify(values);
            if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the pending NPC/card change before editing another value.');
            pending ||= { values: { ...values }, fingerprint, mutationId: mutationId() };
            inFlight = true;
            try { const result = await write(pending.values, { context, mutationId: pending.mutationId }); completed = true;
                return { ...result, detached: result.detached || signal.aborted }; }
            finally { inFlight = false; }
        },
    };
}
