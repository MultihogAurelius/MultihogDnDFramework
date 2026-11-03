import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ open: vi.fn(), editor: null, chatId: 'chat-a' }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ chatId: state.chatId }), getChatViewSignal: () => ({ aborted: false }) }));
vi.mock('../../../multihog/evolution-site-editor.js', () => ({ openEvolutionSiteEditor: state.open }));
vi.mock('../../../multihog/schedule-status.js', () => ({ renderEvolutionScheduleStatus: vi.fn(), holdScheduleControl: () => () => {} }));
vi.mock('../../../multihog/native-schedule-controls.js', () => ({ refreshNativeScheduleControls: vi.fn() }));
vi.mock('../../../multihog/native-agent-configuration.js', () => ({ refreshNativeAgentConfiguration: vi.fn() }));
vi.mock('../../../multihog/evolution-next-due-control.js', () => ({ bindEvolutionNextDueControl: vi.fn() }));
vi.mock('../../../chat-submission-service.js', () => ({ isLorebookTaskRunning: () => false, isUpdaterTaskRunning: () => false }));
vi.mock('../map-evolution.js', () => ({ runMapEvolutionPass: vi.fn(), isMapEvolutionRunning: () => false }));
import { bindEvolutionSiteControls, refreshMapEvolutionSelectedList } from '../../../multihog/evolution-site-controls.js';

let list, elements;
beforeEach(() => {
    vi.clearAllMocks(); state.chatId = 'chat-a'; elements = new Map(); list = {};
    function element(key) {
        if (!elements.has(key)) {
            const value = { length: 1, handlers: {}, empty: vi.fn(), append: vi.fn() };
            for (const name of ['empty', 'append', 'css', 'text', 'attr', 'prop', 'val', 'hide', 'show']) {
                value[name] ||= vi.fn(); value[name].mockReturnValue(value);
            }
            value.on = vi.fn((event, handler) => { value.handlers[event] = handler; return value; });
            elements.set(key, value);
        }
        return elements.get(key);
    }
    vi.stubGlobal('$', element);
    vi.stubGlobal('document', { getElementById: id => id === 'rpg_map_evolution_selected_list' ? list : {} });
    state.editor = { isCurrent: vi.fn(() => true), pending: false, view: { sites: [] }, selectMode: vi.fn(async () => ({ ok: true })) };
    state.open.mockResolvedValue(state.editor);
    bindEvolutionSiteControls();
});
afterEach(() => vi.unstubAllGlobals());

it('binds each mounted list once and routes mode changes through its inspected editor', async () => {
    bindEvolutionSiteControls();
    const button = elements.get('#rpg_map_evolution_selected_none');
    expect(button.on).toHaveBeenCalledOnce();
    await refreshMapEvolutionSelectedList();
    await button.handlers.click.call({});
    expect(state.editor.selectMode).toHaveBeenCalledWith('none');
    expect(state.open).toHaveBeenCalledOnce();
});
it('does not refresh over a pending edit owned by the current list', async () => {
    await refreshMapEvolutionSelectedList(); state.editor.pending = true;
    elements.get('#rpg_map_evolution_selected_list').empty.mockClear();
    await refreshMapEvolutionSelectedList();
    expect(state.open).toHaveBeenCalledOnce(); expect(elements.get('#rpg_map_evolution_selected_list').empty).not.toHaveBeenCalled();
});
it.each(['chat', 'mount'])('rejects a delayed inspection after its %s changes', async change => {
    let resolve; state.open.mockImplementation(() => new Promise(done => { resolve = done; }));
    const refreshing = refreshMapEvolutionSelectedList();
    if (change === 'chat') state.chatId = 'chat-b';
    else { list = {}; bindEvolutionSiteControls(); }
    resolve(state.editor); await refreshing;
    expect(elements.get('#rpg_map_evolution_selected_list').empty).not.toHaveBeenCalled();
});
