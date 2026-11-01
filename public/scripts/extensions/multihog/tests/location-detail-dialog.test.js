import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ popup: null, commit: vi.fn(), current: vi.fn(), refresh: vi.fn(), render: vi.fn(), read: vi.fn() }));
vi.mock('../../../popup.js', () => ({ POPUP_TYPE: { TEXT: 1 }, Popup: class {
    constructor() { fixture.popup = this; }
    async show() {}
} }));
vi.mock('../../../../script.js', () => ({ substituteParams: text => text }));
vi.mock('../memo-processor.js', () => ({ escapeHtml: text => text }));
vi.mock('../dungeon-reality.js', () => ({ stripDungeonMapSection: text => text }));
vi.mock('../portraits.js', () => ({ normalizeLocationPath: text => text, resolveLocationImageWithMeta: () => ({ src: '' }) }));
vi.mock('../../../multihog/visual-settings-dialogs.js', () => ({ showLocationImageSettingsMenu: vi.fn() }));
vi.mock('../../../chat-submission-service.js', () => ({ isLorebookTaskRunning: () => false }));
vi.mock('../../../multihog/visual-state.js', () => ({ readVisualState: () => ({ locationImages: false }) }));
vi.mock('../../../multihog/card-sections-view.js', () => ({ renderSectionsHtml: text => text }));
vi.mock('../../../multihog/agent-view-refresh.js', () => ({ refreshAgentManifestNow: fixture.refresh }));
vi.mock('../../../multihog/active-lore-view.js', () => ({ renderActiveLoreView: fixture.render }));
vi.mock('../../../multihog/manifest-entry-controller.js', () => ({ commitManifestEntry: fixture.commit, isManifestEntryCurrent: fixture.current }));
vi.mock('../../../multihog/lore-catalog.js', () => ({ readCampaignLoreEditEntry: fixture.read, readManifestPinTarget: () => ({}) }));
import { showLocationDetail } from '../../../multihog/location-detail-dialog.js';

describe('direct Location dialog', () => {
    let nodes, item;
    const node = selector => nodes.get(selector);
    beforeEach(() => {
        vi.clearAllMocks(); fixture.popup = null; fixture.current.mockReturnValue(true);
        fixture.commit.mockResolvedValue({ detached: false }); fixture.refresh.mockResolvedValue(); fixture.render.mockResolvedValue({ ok: true });
        nodes = new Map(); item = { id: 'LOC:3', label: 'Town :: Square', content: 'Original description' };
        fixture.read.mockImplementation(async () => item);
        const root = { style: {}, querySelector(selector) {
            if (selector === '.rt-loc-popup-hero-wrap') return null;
            if (!nodes.has(selector)) nodes.set(selector, { style: {}, value: '', disabled: false, handlers: {},
                addEventListener(name, fn) { this.handlers[name] = fn; } });
            return nodes.get(selector);
        } };
        vi.stubGlobal('document', { createElement: () => root });
        vi.stubGlobal('toastr', { error: vi.fn(), success: vi.fn(), warning: vi.fn() });
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    it('rejects another campaign scope before constructing the dialog', async () => {
        fixture.current.mockReturnValue(false); await showLocationDetail(item);
        expect(fixture.popup).toBeNull(); expect(fixture.commit).not.toHaveBeenCalled();
        expect(toastr.error).toHaveBeenCalledWith(expect.stringContaining('campaign changed'), 'Location unavailable');
    });
    it('blocks Close and duplicate saves until the inspected write and view refresh finish', async () => {
        let acknowledge;
        fixture.commit.mockImplementation(() => new Promise(resolve => { acknowledge = resolve; }));
        await showLocationDetail(item); node('.rt-loc-popup-edit-btn').handlers.click();
        node('.rt-loc-popup-textarea').value = 'Updated description';
        const saving = node('.rt-loc-popup-save-btn').handlers.click();
        expect(fixture.popup.onClosing()).toBe(false);
        await node('.rt-loc-popup-save-btn').handlers.click(); expect(fixture.commit).toHaveBeenCalledOnce();
        expect(item.content).toBe('Original description');
        acknowledge({ detached: false }); await saving;
        expect(item.content).toBe('Updated description'); expect(fixture.popup.onClosing()).toBe(true);
        expect(fixture.refresh).toHaveBeenCalledOnce(); expect(fixture.render).toHaveBeenCalledOnce();
        expect(toastr.success).toHaveBeenCalledWith('Location entry saved.', 'Lorebook Agent');
    });
    it('retains the edit and original row after a revision conflict', async () => {
        fixture.commit.mockRejectedValue(new Error('revision conflict'));
        await showLocationDetail(item); node('.rt-loc-popup-edit-btn').handlers.click();
        node('.rt-loc-popup-textarea').value = 'Keep this draft';
        await node('.rt-loc-popup-save-btn').handlers.click();
        expect(node('.rt-loc-popup-textarea').value).toBe('Keep this draft');
        expect(node('.rt-loc-popup-edit').style.display).toBe('flex'); expect(item.content).toBe('Original description');
        expect(toastr.success).not.toHaveBeenCalled(); expect(toastr.error).toHaveBeenCalledWith('revision conflict', 'Lorebook Agent');
    });
    it('does not publish an acknowledgement onto a navigated campaign', async () => {
        fixture.commit.mockImplementation(async () => { fixture.current.mockReturnValue(false); return { detached: true }; });
        await showLocationDetail(item); node('.rt-loc-popup-edit-btn').handlers.click();
        node('.rt-loc-popup-textarea').value = 'Old campaign edit';
        await node('.rt-loc-popup-save-btn').handlers.click();
        expect(item.content).toBe('Original description'); expect(fixture.refresh).not.toHaveBeenCalled();
        expect(fixture.render).not.toHaveBeenCalled(); expect(toastr.success).not.toHaveBeenCalled();
    });
    it('Cancel leaves the local draft unsaved', async () => {
        await showLocationDetail(item); node('.rt-loc-popup-edit-btn').handlers.click();
        node('.rt-loc-popup-textarea').value = 'Discard'; node('.rt-loc-popup-cancel-btn').handlers.click();
        expect(node('.rt-loc-popup-view').style.display).toBe('block'); expect(fixture.commit).not.toHaveBeenCalled();
    });
    it('re-inspects the compact ID after acknowledgement so subsequent edits use a fresh target', async () => {
        const fresh = { id: 'LOC:3', label: item.label, content: 'First edit' };
        fixture.read.mockResolvedValueOnce(item).mockResolvedValue(fresh);
        await showLocationDetail(item);
        node('.rt-loc-popup-edit-btn').handlers.click(); node('.rt-loc-popup-textarea').value = 'First edit';
        await node('.rt-loc-popup-save-btn').handlers.click();
        node('.rt-loc-popup-edit-btn').handlers.click(); node('.rt-loc-popup-textarea').value = 'Second edit';
        await node('.rt-loc-popup-save-btn').handlers.click();
        expect(fixture.commit.mock.calls[0][0]).toBe(item); expect(fixture.commit.mock.calls[1][0]).toBe(fresh);
        expect(fixture.read).toHaveBeenCalledTimes(3); expect(fixture.read).toHaveBeenLastCalledWith('LOC:3', 'LOC');
    });
    it('keeps acknowledged content but disables another edit if fresh inspection fails', async () => {
        fixture.read.mockResolvedValueOnce(item).mockRejectedValue(new Error('HTTP 503'));
        await showLocationDetail(item);
        node('.rt-loc-popup-edit-btn').handlers.click(); node('.rt-loc-popup-textarea').value = 'Acknowledged content';
        await node('.rt-loc-popup-save-btn').handlers.click();
        expect(item.content).toBe('Acknowledged content'); expect(node('.rt-loc-popup-edit-btn').disabled).toBe(true);
        expect(fixture.popup.onClosing()).toBe(true);
        expect(toastr.warning).toHaveBeenCalledWith(expect.stringContaining('was saved'), 'Location saved; inspection unavailable');
    });
});
