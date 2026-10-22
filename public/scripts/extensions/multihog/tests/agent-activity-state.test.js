import { afterEach, describe, expect, it, vi } from 'vitest';
import { readAgentActivityState, readAgentKeysCollapsed, saveAgentKeysCollapsed } from '../../../multihog/agent-activity-state.js';

afterEach(() => { delete globalThis.localStorage; });
describe('acknowledged agent activity state', () => {
    it('reads only the displayed fields from their owners for the immutable loaded chat', () => {
        const read = vi.fn((component, { chatId, fields }) => ({ scopeId: chatId || 'current',
            value: Object.fromEntries(fields.map(field => [field, component])) }));
        const result = readAgentActivityState({ read, identity: () => ({ state: 'loaded', chatId: 'chat-a' }) });
        expect(read).toHaveBeenCalledTimes(3);
        expect(read).toHaveBeenNthCalledWith(1, 'global-config', { fields: ['enabled', 'customSyspromptLibrary',
            'routerRunEvery', 'mapUpdaterEnabled', 'mapUpdaterRunEvery'] });
        expect(read).toHaveBeenNthCalledWith(2, 'campaign-config', { chatId: 'chat-a', fields: ['syspromptModules'] });
        expect(read).toHaveBeenNthCalledWith(3, 'scheduler', { chatId: 'chat-a', fields: ['routerLastRunAt',
            'routerLastRunChatLength', 'mapUpdaterLastRunChatLength'] });
        expect(result.routerLastRunAt).toBe('scheduler');
        expect(Object.isFrozen(result)).toBe(true);
    });
    it('does not query a campaign during global-only startup or a failed load', () => {
        const read = vi.fn();
        for (const state of ['loading', 'failed', 'idle']) {
            expect(readAgentActivityState({ read, identity: () => ({ state, chatId: 'chat-a' }) })).toBeNull();
        }
        expect(read).not.toHaveBeenCalled();
    });
    it('rejects a component from a different campaign rather than displaying it', () => {
        expect(() => readAgentActivityState({ read: () => ({ scopeId: 'chat-b', value: {} }),
            identity: () => ({ state: 'loaded', chatId: 'chat-a' }) })).toThrow('not loaded');
    });
    it('keeps key collapse layout solely in its approved browser-local key', () => {
        const values = new Map();
        globalThis.localStorage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
        expect(readAgentKeysCollapsed()).toBe(false);
        saveAgentKeysCollapsed(true); expect(readAgentKeysCollapsed()).toBe(true);
        saveAgentKeysCollapsed(false); expect(readAgentKeysCollapsed()).toBe(false);
        expect([...values]).toEqual([['rpg_tracker_agent_keys_collapsed', 'false']]);
    });
});
