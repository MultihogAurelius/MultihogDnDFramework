import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, commitLoreDefinitionValue, registerStateSaveDrain } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { validateLoreDefinitionOperation } from './lore-definition-contract.js';

export function readLoreDefinitionView({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const global = read('global-config', { fields: ['routerModules', 'routerCustomTags', 'npcMajorWords', 'npcMinorWords', 'npcCoreSections', 'npcRelationshipMaxDefault'] });
    const chat = identity(); let values = global.value;
    if (chat.state === 'loaded' && chat.chatId) {
        const tracker = read('tracker', { chatId: chat.chatId, fields: ['npcRelationshipMax'] });
        const config = read('campaign-config', { chatId: chat.chatId, fields: ['npcRelationshipBars'] });
        const scheduler = read('scheduler', { chatId: chat.chatId, fields: ['useDdMmYyFormat'] });
        if ([tracker, config, scheduler].some(view => view.scopeId !== chat.chatId)) throw new Error('The lore definition campaign changed.');
        values = { ...values, ...tracker.value, ...config.value, ...scheduler.value };
    }
    return { revision: global.revision, values };
}

/** One pending category intent joins state drains; it never serializes the rendered collection. */
export function createLoreDefinitionEditor({ read = readStateComponent, flush = flushStateSaves, signal = getChatViewSignal,
    write = commitLoreDefinitionValue, register = registerStateSaveDrain, mutationId = generateUuid } = {}) {
    let pending, running, unregister, entering = false;
    async function send() {
        if (running) return running;
        running = (async () => {
            const request = pending;
            if (request.fence.aborted) throw new Error('The lore definition view changed. Reload before editing.');
            const result = await write(request.operation, request.options);
            pending = null; unregister?.(); unregister = null;
            return { ...result, detached: request.fence.aborted };
        })().finally(() => { running = null; });
        return running;
    }
    return { isBusy: () => entering || Boolean(running), hasPending: () => Boolean(pending),
        async submit(operation, expectedRevision) {
            validateLoreDefinitionOperation(operation);
            if (entering || running) throw new Error('Wait for the pending lore definition change.');
            const captured = structuredClone(operation);
            if (pending && (JSON.stringify(captured) !== JSON.stringify(pending.operation) || expectedRevision !== pending.options.expectedRevision)) {
                throw new Error('Retry the pending lore definition change or reload.');
            }
            if (!pending) {
                const fence = signal(); entering = true;
                try {
                    await flush();
                    if (fence.aborted || read('global-config', { fields: [] }).revision !== expectedRevision) throw new Error('The displayed lore definitions changed. Refresh before editing.');
                    pending = { operation: captured, fence, options: { expectedRevision, mutationId: mutationId() } };
                    unregister = register(() => pending ? send() : Promise.resolve());
                } finally { entering = false; }
            }
            return send();
        },
    };
}
