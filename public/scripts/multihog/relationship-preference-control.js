import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { flushStateSaves, readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { getNpcRelationshipMax } from '../extensions/multihog/src/state/relationship-math.js';
import { buildStateTrackerRelationshipCommandInstruction } from '../extensions/multihog/src/state/relationship-prompts.js';
import { commitNativeConfigurationValues } from './native-agent-configuration.js';
import { RELATIONSHIP_PREFERENCE_FIELDS, validateRelationshipPreferences } from './relationship-preferences.js';

/** The dialog owns a local draft; its two global fields join the native configuration writer. */
export async function createRelationshipPreferenceControl({ identity = getChatIdentity, signal = getChatViewSignal,
    flush = flushStateSaves, read = readStateComponent, write = commitNativeConfigurationValues } = {}) {
    const target = { ...identity() }, fence = signal();
    const isCurrent = () => !fence.aborted && identity().state === target.state && identity().chatId === target.chatId;
    if (!['loaded', 'unloaded'].includes(target.state)) throw new Error('The relationship settings view is unavailable.');
    await flush(); if (!isCurrent()) throw new Error('The relationship settings view changed.');
    const global = read('global-config', { fields: [...RELATIONSHIP_PREFERENCE_FIELDS, 'npcRelationshipMaxDefault'] });
    if (global.scopeId !== 'current' || !Number.isSafeInteger(global.revision) || global.revision < 0) throw new Error('Relationship configuration is not loaded.');
    const values = Object.fromEntries(RELATIONSHIP_PREFERENCE_FIELDS.map(key => [key, global.value[key]]));
    validateRelationshipPreferences(values);
    let range = {};
    if (target.state === 'loaded' && target.chatId) {
        const tracker = read('tracker', { chatId: target.chatId, fields: ['npcRelationshipMax'] });
        if (tracker.scopeId !== target.chatId) throw new Error('The relationship settings campaign changed.');
        range = tracker.value;
    }
    const builtInPrompt = buildStateTrackerRelationshipCommandInstruction(getNpcRelationshipMax({ ...global.value, ...range }), false);
    let pending = null, inFlight = false, completed = false;
    return { values: Object.freeze(values), builtInPrompt, isCurrent,
        get pending() { return pending; },
        async save(changes) {
            if (inFlight || completed || !isCurrent()) throw new Error('The relationship settings view changed. Reopen it.');
            validateRelationshipPreferences(changes);
            if (pending && RELATIONSHIP_PREFERENCE_FIELDS.some(key => pending[key] !== changes[key])) throw new Error('Retry the pending relationship change before editing another value.');
            if (!pending && read('global-config', { fields: [] }).revision !== global.revision) throw new Error('Relationship configuration changed while the dialog was open. Reopen it.');
            pending ||= Object.freeze({ ...changes }); inFlight = true;
            try {
                await write('global-config', pending, { chatId: target.chatId || '', signal: fence });
                completed = true; pending = null;
                return { detached: !isCurrent() };
            } finally { inFlight = false; }
        },
    };
}
