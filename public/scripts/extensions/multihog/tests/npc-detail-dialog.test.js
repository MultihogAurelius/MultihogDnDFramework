import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ popup: null, editor: null, view: {}, relationship: null,
    refresh: vi.fn(async () => {}), tracker: vi.fn(), discard: vi.fn(), bindRelationship: vi.fn(), current: vi.fn(),
    renderSections: vi.fn(text => text) }));
vi.mock('../../../popup.js', () => ({ POPUP_TYPE: { TEXT: 1 }, Popup: class {
    constructor() { fixture.popup = this; } async show() {}
} }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => ({ state: 'loaded', chatId: 'chat-a' }) }));
vi.mock('../../../multihog/campaign-records-view.js', () => ({ readCampaignRecordsView: () => fixture.view, readNpcRelationship: () => ({ friendship: 0, affection: 0 }) }));
vi.mock('../../../multihog/npc-entry-editor.js', () => ({ createNpcEntryEditor: async () => fixture.editor }));
vi.mock('../../../multihog/npc-relationship-editor.js', () => ({ createNpcRelationshipEditor: async () => fixture.relationship }));
vi.mock('../../../multihog/npc-relationship-controls.js', () => ({ bindNpcRelationshipControls: fixture.bindRelationship }));
vi.mock('../../../multihog/visual-state.js', () => ({ readVisualState: () => ({}) }));
vi.mock('../../../multihog/manifest-edit-drafts.js', () => ({ manifestDrafts: { discard: fixture.discard } }));
vi.mock('../../../multihog/lore-catalog.js', () => ({ readManifestPinTarget: () => ({}) }));
vi.mock('../../../multihog/manifest-entry-controller.js', () => ({ isManifestEntryCurrent: fixture.current }));
vi.mock('../../../chat-submission-service.js', () => ({ isLorebookTaskRunning: () => false }));
vi.mock('../../../multihog/relationship-tier-view.js', () => ({ renderRelTierDetailed: () => '' }));
vi.mock('../memo-processor.js', () => ({ escapeHtml: value => value }));
vi.mock('../portrait-storage.js', () => ({ lookupCustomPortraitSrc: () => '' }));
vi.mock('../../../multihog/visual-settings-dialogs.js', () => ({ showPortraitSettingsMenu: vi.fn() }));
vi.mock('../../../multihog/tracker-view.js', () => ({ refreshRenderedView: fixture.tracker }));
vi.mock('../../../multihog/agent-view-refresh.js', () => ({ refreshAgentManifestNow: fixture.refresh }));
vi.mock('../../../multihog/card-sections-view.js', () => ({ renderSectionsHtml: fixture.renderSections }));
vi.mock('../../../multihog/campaign-card-library.js', () => ({ saveCampaignNpcToLibrary: vi.fn() }));
import { showNpcDetail } from '../../../multihog/npc-detail-dialog.js';

describe('direct NPC dialog owner', () => {
    let nodes, entry;
    const node = selector => nodes.get(selector);
    beforeEach(() => {
        vi.clearAllMocks(); fixture.popup = null; fixture.current.mockReturnValue(true);
        fixture.view = { npcPortraits: false, npcRelationshipBars: false }; nodes = new Map();
        entry = { id: 'NPC:3', label: 'Sera', content: 'Original bio', keys: ['Sera'] };
        fixture.editor = { entry, assertCurrent: vi.fn(), saveContent: vi.fn(async content => ({ ...entry, content })), generate: vi.fn() };
        fixture.relationship = { relationship: { friendship: 2, affection: 1 }, max: 10, log: [] };
        const root = { style: {}, isConnected: true, querySelector(selector) {
            if (selector === '.rt-npc-popup-portrait-wrap') return null;
            if (!nodes.has(selector)) nodes.set(selector, { style: { display: 'none' }, value: '', disabled: false,
                handlers: {}, focus: vi.fn(), addEventListener(name, fn) { this.handlers[name] = fn; } });
            return nodes.get(selector);
        }, querySelectorAll: () => [...nodes.values()] };
        vi.stubGlobal('document', { createElement: () => root });
        vi.stubGlobal('toastr', { error: vi.fn(), success: vi.fn(), warning: vi.fn() });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('rejects stale scoped cards before opening', async () => {
        fixture.current.mockReturnValue(false); await showNpcDetail(entry);
        expect(fixture.popup).toBeNull(); expect(fixture.editor.assertCurrent).not.toHaveBeenCalled();
    });
    it('passes the inspected structured fields to the card for a field-only NPC', async () => {
        entry.content = '';
        entry.fields = [{ key: 'Body', value: 'Pale eyes.' }];
        await showNpcDetail({ id: entry.id, fields: [{ key: 'Body', value: 'Stale content.' }] });
        expect(fixture.renderSections).toHaveBeenCalledWith('', false, { fields: entry.fields });
    });
    it('awaits Close and clears only the acknowledged chat/entry draft', async () => {
        let resolve; fixture.editor.saveContent.mockImplementation(() => new Promise(done => { resolve = done; }));
        await showNpcDetail(entry); node('.rt-npc-popup-edit-btn').handlers.click(); node('.rt-npc-popup-textarea').value = 'New bio';
        const closing = fixture.popup.onClosing();
        expect(await fixture.popup.onClosing()).toBe(false); expect(fixture.discard).not.toHaveBeenCalled();
        expect(node('.rt-npc-popup-textarea').disabled).toBe(true);
        resolve({ ...entry, content: 'New bio' }); expect(await closing).toBe(true);
        expect(fixture.discard).toHaveBeenCalledWith('chat-a', 'NPC:3'); expect(fixture.editor.saveContent).toHaveBeenCalledOnce();
        expect(node('.rt-npc-popup-textarea').disabled).toBe(false);
    });
    it('retains failed Close drafts and never discards an unacknowledged inline edit', async () => {
        fixture.editor.saveContent.mockRejectedValue(new Error('revision conflict'));
        await showNpcDetail(entry); node('.rt-npc-popup-edit-btn').handlers.click(); node('.rt-npc-popup-textarea').value = 'Keep this';
        expect(await fixture.popup.onClosing()).toBe(false); expect(node('.rt-npc-popup-textarea').value).toBe('Keep this');
        expect(fixture.discard).not.toHaveBeenCalled(); expect(toastr.success).not.toHaveBeenCalled();
    });
    it('keeps Cancel local and permits consecutive acknowledged edits', async () => {
        await showNpcDetail(entry); node('.rt-npc-popup-edit-btn').handlers.click(); node('.rt-npc-popup-textarea').value = 'Discard';
        node('.rt-npc-popup-cancel-btn').handlers.click(); expect(await fixture.popup.onClosing()).toBe(true);
        expect(fixture.editor.saveContent).not.toHaveBeenCalled();
        for (const content of ['First edit', 'Second edit']) {
            node('.rt-npc-popup-edit-btn').handlers.click(); node('.rt-npc-popup-textarea').value = content;
            await node('.rt-npc-popup-save-btn').handlers.click();
        }
        expect(fixture.editor.saveContent.mock.calls.map(([content]) => content)).toEqual(['First edit', 'Second edit']);
    });
    it('does not claim an acknowledged write failed or lock controls when only refresh fails', async () => {
        fixture.refresh.mockRejectedValueOnce(new Error('view unavailable'));
        await showNpcDetail(entry); node('.rt-npc-popup-edit-btn').handlers.click(); node('.rt-npc-popup-textarea').value = 'Saved content';
        await node('.rt-npc-popup-save-btn').handlers.click();
        expect(fixture.discard).toHaveBeenCalledWith('chat-a', 'NPC:3');
        expect(node('.rt-npc-popup-save-btn').disabled).toBe(false);
        expect(toastr.warning).toHaveBeenCalledWith('view unavailable', 'NPC saved; view refresh failed');
        expect(toastr.error).not.toHaveBeenCalled();
    });
    it('ignores late AI preview text after the user changes panes', async () => {
        let resolve; fixture.editor.generate.mockImplementation(() => new Promise(done => { resolve = done; }));
        await showNpcDetail(entry); node('.rt-npc-popup-ai-edit-btn').handlers.click(); node('.rt-npc-popup-ai-instructions').value = 'New coat';
        const generating = node('.rt-npc-popup-ai-generate-btn').handlers.click(); node('.rt-npc-popup-ai-cancel-btn').handlers.click();
        resolve('Late preview'); await generating; expect(node('.rt-npc-popup-ai-preview-text').value).toBe('');
    });
    it('saves an AI preview as a full entry and renders the acknowledged fields', async () => {
        const preview = '[CORE]\nAppearance: Blue coat.\n[/CORE]';
        const fields = [{ key: 'Appearance', value: 'Blue coat.' }];
        fixture.editor.generate.mockResolvedValue(preview);
        fixture.editor.saveContent.mockResolvedValue({ ...entry, fields, content: '' });
        await showNpcDetail(entry);
        node('.rt-npc-popup-ai-edit-btn').handlers.click();
        node('.rt-npc-popup-ai-instructions').value = 'New coat';
        await node('.rt-npc-popup-ai-generate-btn').handlers.click();
        await node('.rt-npc-popup-ai-apply-btn').handlers.click();
        expect(fixture.editor.saveContent).toHaveBeenCalledWith(preview, { fullEntry: true });
        expect(fixture.renderSections).toHaveBeenLastCalledWith('', false, { fields });
        expect(fixture.refresh).toHaveBeenCalledOnce();
    });
    it('binds the inspected relationship editor and refreshes actual view owners after its acknowledgement', async () => {
        fixture.view.npcRelationshipBars = true; await showNpcDetail(entry);
        expect(fixture.bindRelationship.mock.calls[0][1]).toBe(fixture.relationship);
        await fixture.bindRelationship.mock.calls[0][2].afterSaved();
        expect(fixture.refresh).toHaveBeenCalledOnce(); expect(fixture.tracker).toHaveBeenCalledOnce();
    });
});
