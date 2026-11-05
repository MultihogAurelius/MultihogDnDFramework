import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: vi.fn() }));
import { readFileSync } from 'node:fs';

const state = vi.hoisted(() => ({ chatId: 'alpha', global: {}, campaigns: {}, commit: vi.fn(), clear: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: state.chatId, revision: 1 }) }));
vi.mock('../src/state/sqlite-state-store.js', async original => ({
    ...await original(),
    readStateComponent: (component, { fields = [] } = {}) => ({ component, revision: 3, scopeId: state.chatId,
        value: Object.fromEntries(fields.map(field => [field, component === 'global-config' ? state.global[field] : state.campaigns[state.chatId]?.[field]])) }),
    commitGlobalValues: state.commit, commitCampaignValues: state.clear,
}));
beforeEach(() => {
    vi.resetModules(); localStorage.clear();
    state.chatId = 'alpha'; state.global = {}; state.campaigns = {};
    state.commit.mockReset().mockImplementation(async values => { Object.assign(state.global, values); });
    state.clear.mockReset().mockResolvedValue({});
    vi.stubGlobal('toastr', { error: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());

describe('Companion acknowledged component view', () => {
    it('loads typed transcript and isolates chat switching without any transcript write', async () => {
        state.global.adventureCompanionPreferences = { lookback: 7, lookbackAll: true, tutorialMode: true };
        state.campaigns.alpha = { adventureCompanion: { history: [{ role: 'user', content: 'Alpha only' }] } };
        const companion = await import('../adventure-companion.js');
        expect(companion.getAdventureCompanionSnapshot()).toEqual({ lookback: 7, lookbackAll: true, history: [{ role: 'user', content: 'Alpha only' }] });
        expect(companion.isTutorialModeEnabled()).toBe(true);
        state.chatId = 'beta'; companion.loadAdventureCompanionForChat('beta');
        expect(companion.getAdventureCompanionSnapshot()).toEqual({ lookback: 7, lookbackAll: true, history: [] });
        expect(state.clear).not.toHaveBeenCalled(); expect(state.commit).not.toHaveBeenCalled();
    });
    it('defaults to five messages and no documentation fetch', async () => {
        const fetch = vi.spyOn(globalThis, 'fetch');
        const companion = await import('../adventure-companion.js');
        expect(companion.getAdventureCompanionSnapshot()).toEqual({ lookback: 5, lookbackAll: false, history: [] });
        expect(fetch).not.toHaveBeenCalled(); fetch.mockRestore();
    });
    it('writes only global preferences with an expected revision', async () => {
        const companion = await import('../adventure-companion.js');
        await companion.updateAdventureCompanionPreferences({ injectMemo: true, lookback: 17, tutorialMode: true });
        expect(state.commit).toHaveBeenCalledWith({ adventureCompanionPreferences: {
            injectMemo: true, injectLore: false, injectMap: false, tutorialMode: true, lookback: 17, lookbackAll: false,
        } }, { expectedRevision: 3 });
        expect(state.clear).not.toHaveBeenCalled();
    });
    it('reports failed preference writes and restores acknowledged preferences', async () => {
        const companion = await import('../adventure-companion.js');
        state.commit.mockRejectedValueOnce(new Error('revision conflict'));
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        await expect(companion.updateAdventureCompanionPreferences({ injectMemo: true })).rejects.toThrow('revision conflict');
        expect(companion.getAdventureCompanionPreferences().injectMemo).toBe(false);
        expect(toastr.error).toHaveBeenCalledWith('Companion preferences were not saved.', 'CHAT');
        consoleError.mockRestore();
    });
    it('has no browser prompts, action loop, DOM choice selection or transcript flush', () => {
        const source = readFileSync(new URL('../adventure-companion.js', import.meta.url), 'utf8');
        for (const symbol of ['sendAgentTurn', 'runCompanionAgentLoop', 'executeCompanionAction', 'getCurrentCyoaChoices', 'persistCompanionSnapshot', 'flushAdventureCompanionForChat', 'loadDocumentation']) expect(source).not.toContain(symbol);
        expect(source).toContain('await session().submit(text)');
        expect(source).toContain('await commitCampaignValues');
        expect(source).toContain("component: 'companion', expectedRevision: component.revision");
        expect(source).toContain('Inject current site map');
        expect(source).toContain('companionSession?.detach()');
    });
});
