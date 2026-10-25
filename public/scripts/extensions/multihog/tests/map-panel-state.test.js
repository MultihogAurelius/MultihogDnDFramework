import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ chat: { state: 'loaded', chatId: 'chat-a' }, owner: 'chat-a' }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => state.chat }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn() }));
import { readStateComponent } from '../src/state/sqlite-state-store.js';
import { readMapPanelMemo, readMapPanelBacklog, readMapPanelTheme, isMapPanelMappingEnabled } from '../../../multihog/map-panel-state.js';

describe('owning map panel reads', () => {
    beforeEach(() => { state.chat = { state: 'loaded', chatId: 'chat-a' }; state.owner = 'chat-a'; vi.clearAllMocks();
        readStateComponent.mockImplementation((component, { fields }) => {
            const payload = { 'global-config': { enabled: true, trackerTheme: 'rt-test', customSyspromptLibrary: [] },
                tracker: { currentMemo: '[LOCATION]Ward[/LOCATION]' }, map: { mapEvolutionBacklogBySite: { 'LOC:1': [] } },
                'campaign-config': { syspromptModules: { dungeon_reality_and_hidden_mapping: false } } }[component];
            return { scopeId: component === 'global-config' ? 'current' : state.owner, value: Object.fromEntries(fields.map(key => [key, payload[key]])) };
        });
    });
    it('requests only the named owning fields, including committed map enable flags', () => {
        expect(readMapPanelMemo()).toBe('[LOCATION]Ward[/LOCATION]'); expect(readMapPanelBacklog()).toEqual({ 'LOC:1': [] });
        expect(readMapPanelTheme()).toBe('rt-test'); expect(isMapPanelMappingEnabled()).toBe(false);
        expect(readStateComponent.mock.calls).toEqual([
            ['tracker', { chatId: 'chat-a', fields: ['currentMemo'] }], ['map', { chatId: 'chat-a', fields: ['mapEvolutionBacklogBySite'] }],
            ['global-config', { fields: ['trackerTheme'] }], ['global-config', { fields: ['enabled', 'customSyspromptLibrary'] }],
            ['campaign-config', { chatId: 'chat-a', fields: ['syspromptModules'] }],
        ]);
    });
    it('does not read an unloaded campaign and rejects mismatched ownership', () => {
        state.chat = { state: 'unloaded' }; expect(readMapPanelMemo()).toBe(''); expect(readMapPanelBacklog()).toEqual({});
        expect(isMapPanelMappingEnabled()).toBe(false); expect(readStateComponent).not.toHaveBeenCalled();
        state.chat = { state: 'loaded', chatId: 'chat-a' }; state.owner = 'foreign';
        expect(() => readMapPanelMemo()).toThrow('not loaded'); expect(() => readMapPanelBacklog()).toThrow('not loaded');
    });
});
