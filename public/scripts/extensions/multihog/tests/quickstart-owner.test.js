import { beforeEach, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ chatId: 'original', changeAt: '', calls: [], preferences: {},
    save: vi.fn(), read: vi.fn(), flush: vi.fn(), configuration: vi.fn(), character: vi.fn(), bio: vi.fn(), card: vi.fn(), persona: vi.fn(), send: vi.fn() }));
vi.mock('../../../multihog/character-creator-state.js', () => ({ readCreatorPreferences: f.read }));
vi.mock('../../../multihog/character-creator-editor.js', () => ({ saveCharacterCreatorValues: f.save }));
vi.mock('../../../multihog/character-setup-client.js', () => ({ captureCharacterSetupSession: () => {
    const chatId = f.chatId; return { chatId, assertCurrent: () => { if (f.chatId !== chatId) throw new Error('Original campaign changed'); } };
} }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ flushStateSaves: f.flush }));
vi.mock('../../../multihog/main-prompt-runtime.js', () => ({ refreshManagedMain: f.configuration }));
vi.mock('../../../multihog/prompt-configuration-views.js', () => ({ refreshPromptConfigurationViews: vi.fn() }));
vi.mock('../character-creator.js', () => ({ getArchetypesForGenre: () => ['Fighter'], generateQuickStartCharacter: f.character,
    generatePersonaBio: f.bio, addPlayerCardToLorebookAgent: f.card, activateSillyTavernPersona: f.persona }));
vi.mock('../../../chat-submission-service.js', () => ({ submitUserMessage: f.send }));
import { runQuickStart } from '../quickstart.js';
beforeEach(() => {
    vi.stubGlobal('document', {});
    vi.resetAllMocks(); f.chatId = 'original'; f.changeAt = ''; f.calls = [];
    f.preferences = Object.freeze({ onboardingLevel: 1, onboardingGearTier: 'auto', onboardingPersonaWords: '150', onboardingSendStarterMessage: true });
    f.read.mockReturnValue(f.preferences);
    for (const [stage, mock, result] of [['flush', f.flush], ['configuration', f.configuration], ['save', f.save],
        ['character', f.character, { charName: 'Sera' }], ['bio', f.bio, 'A biography'], ['card', f.card, true], ['persona', f.persona, 'avatar.png'], ['send', f.send]]) {
        mock.mockImplementation(async () => { f.calls.push(stage); if (f.changeAt === stage) f.chatId = 'other'; return result; });
    }
    globalThis.toastr = { info: vi.fn(), success: vi.fn(), error: vi.fn() };
});
const root = () => ({ isConnected: true, querySelector: () => null, querySelectorAll: () => [] });
it('waits for acknowledged settings and passes the original campaign to persona creation before submitting', async () => {
    const panel = root(); await runQuickStart('fantasy', panel, 'Sera');
    expect(f.calls).toEqual(['flush', 'configuration', 'save', 'character', 'bio', 'card', 'persona', 'send']);
    expect(f.save).toHaveBeenCalledWith(panel, { onboardingGenre: 'fantasy' });
    expect(f.persona).toHaveBeenCalledWith('Sera', { session: expect.objectContaining({ chatId: 'original' }) });
    expect(f.send).toHaveBeenCalledWith('Begin the adventure', { source: 'multihog:quick-start' });
    expect(toastr.success).toHaveBeenCalledOnce(); expect(f.preferences).not.toHaveProperty('onboardingGenre');
});
it.each(['flush', 'configuration', 'save', 'character', 'bio', 'card', 'persona'])('navigation after %s prevents all later onboarding stages', async stage => {
    f.changeAt = stage; await runQuickStart('fantasy', root());
    expect(f.calls.at(-1)).toBe(stage); expect(f.send).not.toHaveBeenCalled(); expect(toastr.success).not.toHaveBeenCalled();
    expect(toastr.error).toHaveBeenCalledWith(expect.stringContaining('Original campaign changed'), 'Quick Start', expect.anything());
});
it('a failed settings acknowledgement never dispatches a provider request', async () => {
    f.save.mockRejectedValue(new Error('Revision conflict')); await runQuickStart('fantasy', root());
    expect(f.character).not.toHaveBeenCalled(); expect(toastr.success).not.toHaveBeenCalled();
});
it('the no-starter preference completes setup without submitting a chat message', async () => {
    f.read.mockReturnValue({ ...f.preferences, onboardingSendStarterMessage: false }); await runQuickStart('fantasy', root());
    expect(f.persona).toHaveBeenCalledOnce(); expect(f.send).not.toHaveBeenCalled(); expect(toastr.success).toHaveBeenCalledOnce();
});
