import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ identity: { state: 'loaded', chatId: 'original' }, signal: { aborted: false }, run: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => state.identity, getChatViewSignal: () => state.signal }));
vi.mock('../../../multihog/tracker-actions.js', () => ({ runManualTracker: state.run }));
import { captureCharacterSetupSession, runCharacterSetupInstruction } from '../../../multihog/character-setup-client.js';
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
