import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ editor: null, popup: null, refresh: vi.fn(async () => {}) }));
vi.mock('../../../popup.js', () => ({ POPUP_TYPE: { TEXT: 1 }, Popup: class {
    constructor(content) { this.content = content; fixture.popup = this; }
    async show() {}
} }));
vi.mock('../../../multihog/player-card-editor.js', () => ({ createPlayerCardEditor: () => fixture.editor }));
vi.mock('../../../multihog/campaign-records-view.js', () => ({ readCampaignRecordsView: () => ({ npcPortraits: false }) }));
vi.mock('../portraits.js', () => ({ resolvePortraitSrcForPlayerCharacter: () => '' }));
vi.mock('../memo-processor.js', () => ({ escapeHtml: value => value }));
vi.mock('../../../multihog/card-sections-view.js', () => ({ renderSectionsHtml: value => value }));
vi.mock('../../../multihog/campaign-card-library.js', () => ({ saveCampaignNpcToLibrary: vi.fn() }));
vi.mock('../../../multihog/agent-view-refresh.js', () => ({ refreshAgentManifestNow: fixture.refresh }));
import { showPlayerCardDetail } from '../../../multihog/player-card-dialog.js';

describe('direct Player Card dialog owner', () => {
    let nodes;
    const node = selector => nodes.get(selector);
    beforeEach(() => {
        vi.clearAllMocks(); fixture.popup = null; nodes = new Map();
        const root = { style: {}, isConnected: true, querySelector(selector) {
            if (!nodes.has(selector)) nodes.set(selector, { style: { display: 'none' }, value: '', disabled: false,
                handlers: {}, focus: vi.fn(), addEventListener(name, fn) { this.handlers[name] = fn; } });
            return nodes.get(selector);
        }, querySelectorAll: () => [...nodes.values()] };
        vi.stubGlobal('document', { createElement: () => root });
        vi.stubGlobal('toastr', { error: vi.fn(), success: vi.fn(), warning: vi.fn() });
        fixture.editor = { card: { name: 'Sera', bio: 'Original bio' }, assertCurrent: vi.fn(),
            saveBio: vi.fn(async bio => ({ name: 'Sera', bio })), generate: vi.fn() };
    });
    afterEach(() => vi.unstubAllGlobals());

    it('uses the supplied immutable editor and refuses its stale identity before opening', async () => {
        const stale = { assertCurrent() { throw new Error('campaign changed'); } };
        await showPlayerCardDetail(false, { editor: stale });
        expect(fixture.popup).toBeNull(); expect(fixture.editor.assertCurrent).not.toHaveBeenCalled();
        expect(toastr.error).toHaveBeenCalledWith('campaign changed', 'Player Card unavailable');
    });

    it('awaits Close persistence, blocks a second close, and restores control state', async () => {
        let acknowledge;
        fixture.editor.saveBio.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
        await showPlayerCardDetail(true);
        node('.rt-npc-popup-textarea').value = 'Unsaved draft';
        const closing = fixture.popup.onClosing();
        expect(node('.rt-npc-popup-textarea').disabled).toBe(true);
        expect(await fixture.popup.onClosing()).toBe(false);
        expect(fixture.editor.saveBio).toHaveBeenCalledOnce();
        acknowledge({ name: 'Sera', bio: 'Unsaved draft' });
        expect(await closing).toBe(true);
        expect(node('.rt-npc-popup-textarea').disabled).toBe(false);
        expect(fixture.refresh).toHaveBeenCalledOnce();
    });

    it('keeps Close open with its unsaved draft when the write fails', async () => {
        fixture.editor.saveBio.mockRejectedValue(new Error('revision conflict'));
        await showPlayerCardDetail(true);
        node('.rt-npc-popup-textarea').value = 'Keep this draft';
        expect(await fixture.popup.onClosing()).toBe(false);
        expect(node('.rt-npc-popup-textarea').value).toBe('Keep this draft');
        expect(toastr.error).toHaveBeenCalledWith('revision conflict', 'Player Card not saved');
        expect(toastr.success).not.toHaveBeenCalled(); expect(fixture.refresh).not.toHaveBeenCalled();
    });

    it('Cancel discards the edit instead of saving it when Close follows', async () => {
        await showPlayerCardDetail(true);
        node('.rt-npc-popup-textarea').value = 'Discard this draft';
        node('.rt-npc-popup-cancel-btn').handlers.click();
        expect(await fixture.popup.onClosing()).toBe(true);
        expect(fixture.editor.saveBio).not.toHaveBeenCalled();
    });

    it('does not publish AI text after the user leaves its editing pane', async () => {
        let resolve;
        fixture.editor.generate.mockImplementation(() => new Promise(done => { resolve = done; }));
        await showPlayerCardDetail();
        node('.rt-npc-popup-ai-edit-btn').handlers.click();
        node('.rt-npc-popup-ai-instructions').value = 'Change the coat';
        const pending = node('.rt-npc-popup-ai-generate-btn').handlers.click();
        node('.rt-npc-popup-ai-cancel-btn').handlers.click();
        resolve('Late AI preview'); await pending;
        expect(node('.rt-npc-popup-ai-preview-text').value).toBe('');
        expect(fixture.editor.saveBio).not.toHaveBeenCalled();
    });
});
