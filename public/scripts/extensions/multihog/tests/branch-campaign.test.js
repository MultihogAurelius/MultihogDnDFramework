import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ branch: vi.fn(), identity: vi.fn(), signal: vi.fn(), flush: vi.fn() }));
vi.mock('../../../bookmarks.js', () => ({ branchChat: state.branch }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: state.identity, getChatViewSignal: state.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ flushStateSaves: state.flush }));
import { branchCampaignChat } from '../src/features/chat/branch-campaign.js';
afterEach(() => vi.unstubAllGlobals());
function fixture() {
    vi.resetAllMocks();
    const target = { state: 'loaded', chatId: 'source', revision: 3 }, fence = new AbortController();
    const confirm = vi.fn(async () => true), context = { characterId: 0, chat: [{ message_id: 'first' }, { message_id: 'last' }],
        Popup: { show: { confirm } }, openCharacterChat: vi.fn(), openGroupChat: vi.fn() };
    state.identity.mockImplementation(() => target); state.signal.mockReturnValue(fence.signal); state.branch.mockResolvedValue('branch-id');
    vi.stubGlobal('SillyTavern', { getContext: () => context }); vi.stubGlobal('toastr', { warning: vi.fn(), info: vi.fn(), success: vi.fn(), error: vi.fn() });
    return { target, context, confirm };
}
it('delegates creation and immutable-reference navigation to the core branch controller', async () => {
    const f = fixture(); expect(await branchCampaignChat()).toBe('branch-id');
    expect(state.branch).toHaveBeenCalledExactlyOnceWith(1);
    expect(f.context.openCharacterChat).not.toHaveBeenCalled(); expect(f.context.openGroupChat).not.toHaveBeenCalled();
});
it('does not branch if approval is cancelled or the source changes during confirmation', async () => {
    const f = fixture(); f.confirm.mockResolvedValueOnce(false); expect(await branchCampaignChat()).toBeNull();
    expect(state.branch).not.toHaveBeenCalled();
    f.confirm.mockImplementationOnce(async () => { f.target.chatId = 'other'; return true; });
    expect(await branchCampaignChat()).toBeNull(); expect(state.branch).not.toHaveBeenCalled();
});
