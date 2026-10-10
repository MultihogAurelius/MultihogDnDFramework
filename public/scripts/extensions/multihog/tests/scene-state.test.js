import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../multihog/visual-state.js', () => ({ readVisualChatId: vi.fn(), readVisualState: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn() }));
import { readVisualChatId, readVisualState } from '../../../multihog/visual-state.js';
import { readStateComponent } from '../src/state/sqlite-state-store.js';
import { readSceneViewState } from '../../../multihog/scene-state.js';

describe('acknowledged Scene View state', () => {
    beforeEach(() => {
        vi.clearAllMocks(); readVisualChatId.mockReturnValue('chat');
        readVisualState.mockReturnValue({ currentMemo: 'Acknowledged memo', customPortraits: {} });
        readStateComponent.mockImplementation(component => component === 'global-config'
            ? { value: { enabled: true, agentImmersionMode: true, customSyspromptLibrary: [] } }
            : { scopeId: 'chat', value: { syspromptModules: { dungeon_reality_and_hidden_mapping: true } } });
    });
    it('joins only the selected owning components without the mutable settings facade', () => {
        expect(readSceneViewState()).toMatchObject({ currentMemo: 'Acknowledged memo', enabled: true,
            syspromptModules: { dungeon_reality_and_hidden_mapping: true } });
        expect(readStateComponent.mock.calls).toEqual([
            ['global-config', { fields: ['enabled', 'agentImmersionMode', 'customSyspromptLibrary'] }],
            ['campaign-config', { chatId: 'chat', fields: ['syspromptModules'] }],
        ]);
        expect(Object.isFrozen(readSceneViewState())).toBe(true);
    });
    it('does not read an unloaded campaign and fails closed on mismatched component ownership', () => {
        readVisualChatId.mockReturnValue(null);
        expect(readSceneViewState().syspromptModules).toEqual({});
        expect(readStateComponent).toHaveBeenCalledTimes(1);
        readVisualChatId.mockReturnValue('chat');
        readStateComponent.mockReturnValue({ scopeId: 'other', value: {} });
        expect(() => readSceneViewState()).toThrow('not loaded');
    });
});
