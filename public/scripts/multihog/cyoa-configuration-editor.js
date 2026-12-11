import { generateUuid } from './uuid.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves, commitCyoaConfigurationValue } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { CYOA_DEFAULTS, validateCyoaIntent, validCyoaAcknowledgement } from './cyoa-configuration-contract.js';
import { CYOA_VISUAL_CONFIG_KEYS } from '../extensions/multihog/src/state/chat-setup.js';
import { narratorConfigurationComponent, readNarratorConfiguration } from './narrator-defaults.js';

export function readCyoaVisualConfiguration({ read = readStateComponent } = {}) {
    const global = read('global-config', { fields: ['cyoaVisualConfig'] });
    return Object.fromEntries(CYOA_VISUAL_CONFIG_KEYS.map(key => [key, global.value.cyoaVisualConfig?.[key] ?? CYOA_DEFAULTS[key]]));
}
export function readCyoaConfiguration({ read = readStateComponent, identity = getChatIdentity } = {}) {
    const target = identity();
    const narrator = narratorConfigurationComponent(target) ? readNarratorConfiguration(read, target, ['cyoaConfig']) : {};
    const config = { ...structuredClone(CYOA_DEFAULTS), ...narrator.cyoaConfig };
    Object.assign(config, readCyoaVisualConfiguration({ read }));
    return config;
}
export async function createCyoaConfigurationEditor({ flush = flushStateSaves, identity = getChatIdentity, signal = getChatViewSignal,
    capture = captureUtilityEditorContext, assert = assertUtilityEditorContext, read = readCyoaConfiguration,
    write = commitCyoaConfigurationValue, mutationId = generateUuid } = {}) {
    const target = identity(), fence = signal();
    const component = narratorConfigurationComponent(target);
    const current = () => !!component && !fence.aborted && identity().state === target.state && identity().chatId === target.chatId;
    await flush(); if (!current()) throw new Error('The CYOA configuration view changed. Reopen it before editing.');
    const chatId = target.chatId || '';
    let context = { ...capture({ globalFields: [] }), viewSignal: fence }, config = read(), pending, running = false;
    if ((context.chat?.chatId || '') !== chatId) throw new Error('The CYOA campaign changed.');
    return { isCurrent: current, read: () => structuredClone(config), async commit(operation) {
        validateCyoaIntent(operation);
        if (!current() || running) throw new Error('A current, non-overlapping CYOA editor is required.');
        if (pending && JSON.stringify(pending.operation) !== JSON.stringify(operation)) throw new Error('Retry the pending CYOA change or reopen the editor.');
        pending ||= { operation: structuredClone(operation), context, mutationId: mutationId() };
        running = true;
        try {
            assert(pending.context);
            const result = await write(pending.operation, { context: pending.context, mutationId: pending.mutationId });
            if (!current() || result.detached) return { ...result, detached: true };
            if (!validCyoaAcknowledgement(result, pending.operation, pending.context)) throw new Error('Invalid CYOA acknowledgement. Reload before editing.');
            const next = { ...capture({ globalFields: [] }), viewSignal: fence };
            if ((next.chat?.chatId || '') !== chatId || (next.chat?.revision ?? 0) !== result.chatRevision
                || next.globalView.revision !== result.revisions['global-config'] || next.campaignView?.revision !== result.revisions['campaign-config']) {
                throw new Error('CYOA changed after acknowledgement. Reopen the editor.');
            }
            context = next; config = read(); pending = null;
            return result;
        } finally { running = false; }
    } };
}
