import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn(), capture: vi.fn(), assert: vi.fn(), profile: vi.fn(), run: vi.fn(), signal: { aborted: false } }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: state.read, commitCampaignValues: state.commit }));
vi.mock('../../../chat-state-client.js', () => ({ getChatViewSignal: () => state.signal }));
vi.mock('../../../multihog/utility-editor-context.js', () => ({ captureUtilityEditorContext: state.capture, assertUtilityEditorContext: state.assert }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: state.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: state.run }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createPlayerCardEditor } from '../../../multihog/player-card-editor.js';

describe('revision-bound Player Card editor', () => {
    let view;
    beforeEach(() => {
        vi.resetAllMocks(); state.signal = { aborted: false };
        view = { scopeId: 'campaign', revision: 7, value: { playerCharacter: { name: 'Sera', bio: 'Original', extension: { keep: true } } } };
        state.read.mockImplementation(() => view);
        state.commit.mockImplementation(async values => { view = { ...view, revision: view.revision + 1, value: values }; return view; });
        state.capture.mockReturnValue({ chat: { chatId: 'campaign', revision: 2 }, globalView: { revision: 3, value: {} }, campaignView: { revision: 4 }, trackerView: { revision: 7 } });
        state.profile.mockResolvedValue({ id: 'profile', revision: 5 });
        state.run.mockResolvedValue({ output: { bio: 'Revised' } });
    });
    it('saves only a detached card at its inspected tracker revision, preserving extensions', async () => {
        const editor = createPlayerCardEditor();
        const original = editor.card;
        expect(await editor.saveBio('Revised')).toEqual({ ...original, bio: 'Revised' });
        expect(original.bio).toBe('Original');
        expect(state.commit).toHaveBeenCalledWith({ playerCharacter: { ...original, bio: 'Revised' } }, { chatId: 'campaign', component: 'tracker', expectedRevision: 7 });
        await editor.saveBio('Another edit');
        expect(state.commit.mock.calls[1][1].expectedRevision).toBe(8);
    });
    it('failed saves leave the committed card untouched', async () => {
        const editor = createPlayerCardEditor();
        state.commit.mockRejectedValue(new Error('Conflict'));
        await expect(editor.saveBio('Unsaved')).rejects.toThrow('Conflict');
        expect(editor.card.bio).toBe('Original');
    });
    it('unlinks using a revisioned delete without mutating the original card', async () => {
        const editor = createPlayerCardEditor();
        const original = editor.card;
        await editor.unlink();
        expect(state.commit).toHaveBeenCalledWith({ playerCharacter: undefined }, { chatId: 'campaign', component: 'tracker', expectedRevision: 7 });
        expect(original.bio).toBe('Original');
    });
    it('generates a typed preview without writing or sending card content', async () => {
        const editor = createPlayerCardEditor();
        expect(await editor.generate('Make her patient')).toBe('Revised');
        expect(state.run).toHaveBeenCalledWith(expect.objectContaining({ callerId: 'panel-pc-ai-edit', expectedTrackerRevision: 7, intent: { kind: 'player-card-edit', instructions: 'Make her patient' } }));
        expect(state.run.mock.calls[0][0]).not.toHaveProperty('messages');
        expect(state.commit).not.toHaveBeenCalled();
        expect(editor.card.bio).toBe('Original');
    });
    it.each(['revision', 'navigation'])('rejects a stale %s editor before a save or model dispatch', async cause => {
        const editor = createPlayerCardEditor();
        if (cause === 'revision') view = { ...view, revision: 8 }; else state.signal.aborted = true;
        await expect(editor.saveBio('Unsaved')).rejects.toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        await expect(editor.generate('Make her patient')).rejects.toThrow();
        expect(state.run).not.toHaveBeenCalled(); expect(state.commit).not.toHaveBeenCalled();
    });
    it('discards a result if the tracker changed while the model ran', async () => {
        const editor = createPlayerCardEditor();
        state.run.mockImplementation(async () => { view = { ...view, revision: 8 }; return { output: { bio: 'Revised' } }; });
        await expect(editor.generate('Change')).rejects.toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(state.commit).not.toHaveBeenCalled();
    });
});
