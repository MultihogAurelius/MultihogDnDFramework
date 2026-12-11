import { generateUuid } from './uuid.js';
import { loadCartridgeValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { getChatViewSignal } from '../chat-state-client.js';

export function inspectCartridgeLoad(cartridgeId, { capture = captureUtilityEditorContext, assert = assertUtilityEditorContext,
    write = loadCartridgeValues, signal = getChatViewSignal(), newMutationId = generateUuid } = {}) {
    const context = capture({ globalFields: ['gameCartridges'] });
    if (!context.chat) throw new Error('Open a campaign before loading a Game Cartridge.');
    if (cartridgeId !== '__stock__' && !context.globalView.value.gameCartridges?.some(row => row.id === cartridgeId)) throw new Error('The reviewed cartridge no longer exists.');
    context.viewSignal = signal;
    let pending, inFlight = false, completed = false;
    return { async submit(groups) {
        if (inFlight || completed || signal?.aborted) throw new Error('The cartridge review is no longer writable.');
        assert(context);
        const fingerprint = JSON.stringify(groups);
        if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the original cartridge selection or reload.');
        pending ||= { fingerprint, groups: structuredClone(groups), mutationId: newMutationId() };
        inFlight = true;
        try {
            const result = await write(cartridgeId, pending.groups, { context, mutationId: pending.mutationId });
            completed = true;
            return { ...result, detached: result.detached || !!signal?.aborted };
        } finally { inFlight = false; }
    } };
}
