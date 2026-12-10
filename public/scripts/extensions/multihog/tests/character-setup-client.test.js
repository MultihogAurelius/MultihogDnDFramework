import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ identity: { state: 'loaded', chatId: 'original' }, signal: { aborted: false },
    run: vi.fn(), open: vi.fn(), flush: vi.fn(), memo: vi.fn(), name: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => state.identity, getChatViewSignal: () => state.signal }));
vi.mock('../../../multihog/tracker-actions.js', () => ({ runManualTracker: state.run }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ flushStateSaves: state.flush }));
vi.mock('../../../multihog/character-creator-state.js', () => ({ readCharacterCreationMemo: state.memo }));
vi.mock('../src/ui/game-master-card.js', () => ({ openGameMasterCampaign: state.open }));
vi.mock('../../../../script.js', () => ({ nameNarratorCampaign: state.name }));
import { captureCharacterSetupSession, ensureCharacterSetupSession, runCharacterSetupInstruction } from '../../../multihog/character-setup-client.js';
describe('campaign-bound character setup', () => {
    beforeEach(() => { vi.resetAllMocks(); state.identity = { state: 'loaded', chatId: 'original' }; state.signal = { aborted: false }; state.run.mockResolvedValue({ success: true, changed: true }); });
    afterEach(() => vi.clearAllMocks());
    it('returns a follow-on guard only after acknowledgement', async () => {
        const result = await runCharacterSetupInstruction('Create a fighter.', { connectionSettings: { connectionSource: 'profile' } });
        expect(result.chatId).toBe('original');
        expect(state.run).toHaveBeenCalledWith({ mode: 'character-setup', instruction: 'Create a fighter.', systemPromptMode: 'modules_only' }, { connectionSource: 'profile' });
        expect(() => result.assertCurrent()).not.toThrow();
        state.signal.aborted = true;
        expect(() => result.assertCurrent()).toThrow(expect.objectContaining({ code: 'CHARACTER_SETUP_DETACHED' }));
    });
    it.each(['failed', 'cancelled', 'detached'])('stops onboarding after %s work', async status => {
        state.run.mockResolvedValue({ success: false, status, message: 'Not committed.' });
        await expect(runCharacterSetupInstruction('Create')).rejects.toThrow('Not committed');
    });
    it('does not continue on another chat, even when the original task succeeded', async () => {
        state.run.mockImplementation(async () => { state.identity = { state: 'loaded', chatId: 'other' }; return { success: true }; });
        await expect(runCharacterSetupInstruction('Create')).rejects.toThrow(expect.objectContaining({ code: 'CHARACTER_SETUP_DETACHED' }));
    });
    it('requires a loaded campaign before dispatch', async () => {
        state.identity.state = 'failed';
        await expect(runCharacterSetupInstruction('Create')).rejects.toThrow('Load a campaign');
        expect(state.run).not.toHaveBeenCalled();
        expect(state.open).not.toHaveBeenCalled();
    });
    it('opens a new campaign before Tracker work and names it from the committed character and genre', async () => {
        state.identity = { state: 'unloaded', chatId: '' };
        const oldSignal = state.signal;
        const created = { chatId: 'new-campaign', name: 'Sci-Fi Campaign' };
        const order = [];
        state.flush.mockImplementation(async () => { order.push('flush'); });
        state.open.mockImplementation(async () => {
            order.push('open');
            oldSignal.aborted = true;
            state.identity = { state: 'loaded', ...created };
            state.signal = { aborted: false };
            return created;
        });
        state.run.mockImplementation(async () => { order.push('tracker'); return { success: true }; });
        state.memo.mockReturnValue('[CHARACTER]\nName: Sera\n[/CHARACTER]');
        state.name.mockImplementation(async () => { order.push('name'); });
        const session = await ensureCharacterSetupSession({ genre: 'scifi', prepare: async () => { order.push('prepare'); } });
        expect(await runCharacterSetupInstruction('Create', { session, genre: 'scifi' })).toMatchObject({ chatId: 'new-campaign' });
        expect(order).toEqual(['flush', 'prepare', 'open', 'tracker', 'name']);
        expect(state.open).toHaveBeenCalledWith(oldSignal, 'Sci-Fi Campaign');
        expect(state.name).toHaveBeenCalledWith('Sera — Sci-Fi', created, state.signal);
    });
    it('never sends character generation after a failed or superseded campaign open', async () => {
        state.identity = { state: 'unloaded', chatId: '' };
        state.open.mockRejectedValueOnce(new Error('Creation failed'));
        await expect(runCharacterSetupInstruction('Create')).rejects.toThrow('Creation failed');
        state.open.mockImplementation(async () => {
            state.identity = { state: 'loaded', chatId: 'another-campaign' };
            return { chatId: 'new-campaign' };
        });
        await expect(runCharacterSetupInstruction('Create')).rejects.toThrow(expect.objectContaining({ code: 'CHARACTER_SETUP_DETACHED' }));
        expect(state.run).not.toHaveBeenCalled();
    });
    it('reuses an open campaign and leaves its title alone', async () => {
        await runCharacterSetupInstruction('Create', { genre: 'fantasy', characterName: 'Sera' });
        expect(state.open).not.toHaveBeenCalled();
        expect(state.name).not.toHaveBeenCalled();
    });
    it('a session captured before a settings save cannot submit into the next chat', async () => {
        const session = captureCharacterSetupSession();
        state.identity = { state: 'loaded', chatId: 'other' };
        await expect(runCharacterSetupInstruction('Create', { session })).rejects.toThrow(expect.objectContaining({ code: 'CHARACTER_SETUP_DETACHED' }));
        expect(state.run).not.toHaveBeenCalled();
    });
    it('navigating away and back does not revive the old session', async () => {
        const session = captureCharacterSetupSession();
        state.signal.aborted = true;
        await expect(runCharacterSetupInstruction('Create', { session })).rejects.toThrow(expect.objectContaining({ code: 'CHARACTER_SETUP_DETACHED' }));
        expect(state.run).not.toHaveBeenCalled();
    });
});
