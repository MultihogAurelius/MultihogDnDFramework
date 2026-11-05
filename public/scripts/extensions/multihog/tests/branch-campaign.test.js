import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ branch: vi.fn(), identity: vi.fn(), signal: vi.fn(), flush: vi.fn(), confirm: vi.fn() }));
vi.mock('../../../../script.js', () => ({ this_chid: 0, chat: [{ message_id: 'first' }, { message_id: 'last' }] }));
vi.mock('../../../group-chats.js', () => ({ selected_group: null }));
vi.mock('../../../popup.js', () => ({ Popup: { show: { confirm: state.confirm } } }));
vi.mock('../../../bookmarks.js', () => ({ branchChat: state.branch }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: state.identity, getChatViewSignal: state.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ flushStateSaves: state.flush }));
import { branchCampaignChat } from '../src/features/chat/branch-campaign.js';
afterEach(() => vi.unstubAllGlobals());
function fixture() {
    vi.resetAllMocks();
    const target = { state: 'loaded', chatId: 'source', revision: 3 }, fence = new AbortController();
    state.confirm.mockResolvedValue(true);
    state.identity.mockImplementation(() => target); state.signal.mockReturnValue(fence.signal); state.branch.mockResolvedValue('branch-id');
    vi.stubGlobal('toastr', { warning: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn() });
    return { target, confirm: state.confirm };
}
it('delegates creation and immutable-reference navigation to the core branch controller', async () => {
    fixture(); expect(await branchCampaignChat()).toBe('branch-id');
    expect(state.branch).toHaveBeenCalledExactlyOnceWith(1);
});
it('does not branch if approval is cancelled or the source changes during confirmation', async () => {
    const f = fixture(); f.confirm.mockResolvedValueOnce(false); expect(await branchCampaignChat()).toBeNull();
    expect(state.branch).not.toHaveBeenCalled();
    f.confirm.mockImplementationOnce(async () => { f.target.chatId = 'other'; return true; });
    expect(await branchCampaignChat()).toBeNull(); expect(state.branch).not.toHaveBeenCalled();
});
