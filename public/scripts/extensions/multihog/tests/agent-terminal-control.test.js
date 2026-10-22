import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const state = vi.hoisted(() => ({ chatId: 'chat-a', signal: null, read: vi.fn(), draft: vi.fn(),
    campaign: vi.fn(), global: vi.fn(), capture: vi.fn(), run: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ chatId: state.chatId }), getChatViewSignal: () => state.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: state.read, saveDirectPromptDraft: state.draft,
    commitCampaignValues: state.campaign, commitGlobalValues: state.global }));
vi.mock('../../../multihog/lorebook-actions.js', () => ({ captureLorebookTask: state.capture }));
import { wireAgentTerminalDirectPrompts } from '../src/ui/panel/agent-terminal-direct.js';

let panel, controller, tracker;
beforeEach(() => {
    vi.clearAllMocks(); controller = new AbortController(); state.signal = controller.signal; state.chatId = 'chat-a';
    state.read.mockImplementation((component, { fields }) => ({ component, scopeId: component === 'global-config' ? 'current' : state.chatId,
        revision: component === 'global-config' ? 4 : 7, value: Object.fromEntries(fields.map(key => [key, 0])) }));
    state.draft.mockResolvedValue(undefined); state.campaign.mockResolvedValue({}); state.global.mockResolvedValue({});
    state.run.mockResolvedValue({ status: 'finalized' }); state.capture.mockReturnValue({ isCurrent: () => !controller.signal.aborted, run: state.run });
    tracker = vi.fn().mockResolvedValue({ success: true });
    const elements = new Map();
    const element = value => Object.assign(new EventTarget(), { value, style: {}, scrollHeight: 16,
        click() { this.dispatchEvent(new Event('click')); } });
    for (const id of ['lorebook_agent', 'state_tracker']) {
        elements.set(`#rt-terminal-direct-${id}`, element('Instruction'));
        elements.set(`#rt-terminal-direct-lookback-${id}`, element('0'));
        const run = element('');
        elements.set(`.rt-agent-terminal-direct-run[data-terminal-tab="${id}"]`, run);
        elements.set(`[data-terminal-tab="${id}"]`, run);
    }
    panel = { querySelector: selector => elements.get(selector) || null };
    vi.stubGlobal('getComputedStyle', () => ({ lineHeight: '16' }));
    globalThis.toastr = { error: vi.fn(), warning: vi.fn(), info: vi.fn(), success: vi.fn() };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    wireAgentTerminalDirectPrompts({ agentPanel: panel, agentsBusy: () => false, sendDirectPrompt: tracker });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const button = tab => panel.querySelector(`[data-terminal-tab="${tab}"]`);
const input = tab => panel.querySelector(`#rt-terminal-direct-${tab}`);
const lookback = tab => panel.querySelector(`#rt-terminal-direct-lookback-${tab}`);
it('keeps drafts local to the control and sends explicit captured campaign affinity', () => {
    input('lorebook_agent').value = 'Unsent'; input('lorebook_agent').dispatchEvent(new Event('input'));
    expect(state.draft).toHaveBeenCalledWith('routerDirectPrompt', 'Unsent', 600,
        expect.objectContaining({ chatId: 'chat-a', viewSignal: controller.signal }));
    expect(state.campaign).not.toHaveBeenCalled();
});
it('preserves zero lookback and captures the task only after the draft acknowledgement', async () => {
    let release; state.draft.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    button('lorebook_agent').click();
    await vi.waitFor(() => expect(state.draft).toHaveBeenCalled());
    expect(state.capture).not.toHaveBeenCalled(); release();
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledWith({ mode: 'direct', instruction: 'Instruction', lookback: 0 }));
    expect(input('lorebook_agent').value).toBe('');
});
it('does not dispatch or clear a new view after navigation during acknowledgement', async () => {
    let release; state.draft.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    button('lorebook_agent').click(); await vi.waitFor(() => expect(state.draft).toHaveBeenCalled());
    controller.abort(); state.chatId = 'chat-b'; input('lorebook_agent').value = 'New campaign draft'; release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(state.capture).not.toHaveBeenCalled(); expect(state.run).not.toHaveBeenCalled();
    expect(input('lorebook_agent').value).toBe('New campaign draft');
});
it('does not erase typing entered while a clear is pending and suppresses duplicate submissions', async () => {
    let release; state.draft.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    button('lorebook_agent').click(); button('lorebook_agent').click();
    await vi.waitFor(() => expect(state.draft).toHaveBeenCalledTimes(1));
    input('lorebook_agent').value = 'Next instruction'; release();
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledTimes(1));
    expect(input('lorebook_agent').value).toBe('Next instruction');
});
it('saves campaign and global lookbacks through their inspected owning revision', async () => {
    lookback('lorebook_agent').value = '2'; lookback('lorebook_agent').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(state.campaign).toHaveBeenCalledWith({ routerDirectLookback: 2 }, { chatId: 'chat-a', expectedRevision: 7 }));
    lookback('state_tracker').value = '3'; lookback('state_tracker').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(state.global).toHaveBeenCalledWith({ directPromptContext: 3 }, { chatId: 'chat-a', expectedRevision: 4 }));
});
it('reports a failed lookback save and does not dispatch the agent', async () => {
    state.campaign.mockRejectedValue(new Error('Conflict'));
    lookback('lorebook_agent').value = '3'; lookback('lorebook_agent').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(toastr.error).toHaveBeenCalled()); button('lorebook_agent').click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(state.capture).not.toHaveBeenCalled(); expect(state.run).not.toHaveBeenCalled(); expect(state.draft).not.toHaveBeenCalled();
});
it('keeps the submitted text visible when clearing the stored draft fails', async () => {
    state.draft.mockRejectedValue(new Error('Draft conflict'));
    button('lorebook_agent').click();
    await vi.waitFor(() => expect(toastr.error).toHaveBeenCalled());
    expect(input('lorebook_agent').value).toBe('Instruction');
    expect(state.capture).not.toHaveBeenCalled(); expect(state.run).not.toHaveBeenCalled();
});
it('does not erase a newer draft typed while the lookback commit is pending', async () => {
    let release; state.campaign.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    lookback('lorebook_agent').value = '2'; button('lorebook_agent').click();
    await vi.waitFor(() => expect(state.campaign).toHaveBeenCalled());
    input('lorebook_agent').value = 'Next instruction'; release();
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledWith({ mode: 'direct', instruction: 'Instruction', lookback: 2 }));
    expect(state.draft).not.toHaveBeenCalled(); expect(input('lorebook_agent').value).toBe('Next instruction');
});
it('does not carry a failed lookback promise into an A-to-B-to-A navigation', async () => {
    state.campaign.mockRejectedValueOnce(new Error('Conflict'));
    lookback('lorebook_agent').value = '3'; lookback('lorebook_agent').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(toastr.error).toHaveBeenCalled());
    controller.abort(); state.chatId = 'chat-b';
    controller = new AbortController(); state.signal = controller.signal; state.chatId = 'chat-a';
    lookback('lorebook_agent').value = '0'; button('lorebook_agent').click();
    await vi.waitFor(() => expect(state.run).toHaveBeenCalledTimes(1));
});
it('contains no flat settings injection or catch-and-ignore writer', () => {
    const source = readFileSync(new URL('../src/ui/panel/agent-terminal-direct.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/getSettings|saveSettingsFields|catch\(\(\)\s*=>\s*\{\}/);
});
