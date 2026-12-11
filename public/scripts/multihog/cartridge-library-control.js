import { generateUuid } from './uuid.js';
import { commitCartridgeValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { getChatViewSignal } from '../chat-state-client.js';

export function inspectCartridgeOperation(type, cartridgeId = null, { capture = captureUtilityEditorContext, assert = assertUtilityEditorContext,
    write = commitCartridgeValues, signal = getChatViewSignal(), newMutationId = generateUuid } = {}) {
    if (!['create', 'update', 'metadata', 'delete', 'import'].includes(type)) throw new Error('Unknown cartridge operation.');
    const context = capture({ globalFields: ['gameCartridges'] });
    if (['update', 'metadata', 'delete'].includes(type) && !context.globalView.value.gameCartridges?.some(row => row.id === cartridgeId)) throw new Error('The reviewed cartridge no longer exists.');
    context.viewSignal = signal;
    let pending, inFlight = false, completed = false;
    return { async submit(values = {}) {
        if (inFlight || completed || signal?.aborted) throw new Error('The cartridge review is no longer writable.');
        assert(context);
        const operation = { ...structuredClone(values), type, ...(cartridgeId !== null ? { cartridgeId } : {}) };
        const fingerprint = JSON.stringify(operation);
        if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the original cartridge operation or reload.');
        pending ||= { operation, fingerprint, mutationId: newMutationId() }; inFlight = true;
        try {
            const result = await write(pending.operation, { context, mutationId: pending.mutationId });
            completed = true;
            return { ...result, detached: result.detached || !!signal?.aborted };
        } catch (error) { if (signal?.aborted) error.detached = true; throw error; }
        finally { inFlight = false; }
    } };
}
