import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: vi.fn() }));
import { resolveNativeUtilityProfile } from '../../../native-generation-profile.js';
import { readFileSync } from 'node:fs';

const state = vi.hoisted(() => ({ chatState: 'loaded', chatId: 'alpha', revision: 3, global: {}, campaigns: {}, commit: vi.fn(), clear: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../../../chat-state-client.js', () => ({
    getChatIdentity: () => ({ state: state.chatState, chatId: state.chatId, revision: state.chatState === 'loaded' ? 1 : 0 }),
    getChatViewSignal: () => new AbortController().signal,
}));
vi.mock('../../../native-settings-source.js', () => ({ flushNativeSettingsSource: vi.fn().mockResolvedValue(1) }));
vi.mock('../src/state/sqlite-state-store.js', async original => ({
    ...await original(),
    readStateComponent: (component, { fields = [] } = {}) => {
        if (component !== 'global-config' && (!state.chatId || state.chatState !== 'loaded')) {
            throw Object.assign(new Error('The requested campaign is not loaded.'), { code: 'CAMPAIGN_NOT_LOADED' });
        }
        return { component, revision: state.revision, scopeId: component === 'global-config' ? 'current' : state.chatId,
            value: Object.fromEntries(fields.map(field => [field, component === 'global-config' ? state.global[field] : state.campaigns[state.chatId]?.[field]])) };
    },
    commitGlobalValues: state.commit, commitCampaignValues: state.clear, flushStateSaves: vi.fn().mockResolvedValue(undefined),
}));
beforeEach(() => {
    vi.resetModules(); localStorage.clear();
    state.chatState = 'loaded'; state.chatId = 'alpha'; state.revision = 3; state.global = {}; state.campaigns = {};
    state.commit.mockReset().mockImplementation(async values => { Object.assign(state.global, values); });
    state.clear.mockReset().mockResolvedValue({});
    vi.mocked(resolveNativeUtilityProfile).mockReset().mockResolvedValue({ id: 'saved-profile', revision: 2 });
    vi.stubGlobal('toastr', { error: vi.fn(), warning: vi.fn() });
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

describe('Companion message edit and delete controls', () => {
    function wireCommitPersistence() {
        state.clear.mockImplementation(async (values, { chatId, component, expectedRevision }) => {
            expect(component).toBe('companion');
            expect(expectedRevision).toBe(state.revision);
            state.campaigns[chatId] = { ...(state.campaigns[chatId] || {}), ...values };
            state.revision += 1;
            return { revision: state.revision };
        });
    }

    function createCompanionDomFixture() {
        class StubClassList {
            constructor(initial = []) {
                this.set = new Set(initial);
            }
            add(...names) { names.forEach(n => this.set.add(n)); }
            remove(...names) { names.forEach(n => this.set.delete(n)); }
            toggle(name, force) {
                if (force === undefined) {
                    if (this.set.has(name)) { this.set.delete(name); return false; }
                    this.set.add(name); return true;
                }
                if (force) this.set.add(name); else this.set.delete(name);
                return !!force;
            }
            contains(name) { return this.set.has(name); }
        }
        class StubElement {
            constructor(tag = 'div', { id = '', classes = [], dataset = {}, value = '', disabled = false } = {}) {
                this.tagName = tag.toUpperCase();
                this.id = id;
                this.classList = new StubClassList(classes);
                this.dataset = { ...dataset };
                this.style = {};
                this.value = value;
                this.disabled = disabled;
                this.scrollTop = 0;
                this.scrollHeight = 120;
                this.listeners = new Map();
                this.attributes = new Map();
                this.children = [];
            }
            setAttribute(name, val) { this.attributes.set(name, String(val)); }
            getAttribute(name) { return this.attributes.get(name) ?? null; }
            addEventListener(type, fn) {
                if (!this.listeners.has(type)) this.listeners.set(type, []);
                this.listeners.get(type).push(fn);
            }
            dispatch(type, event = {}) {
                const full = {
                    target: this,
                    preventDefault: vi.fn(),
                    stopPropagation: vi.fn(),
                    stopImmediatePropagation: vi.fn(),
                    ...event,
                };
                for (const fn of this.listeners.get(type) || []) fn(full);
                return full;
            }
            closest(selector) {
                if (selector === 'button[data-rt-msg-action]' && this.tagName === 'BUTTON' && this.dataset.rtMsgAction) return this;
                if (selector === '.rt-chat-gear-wrap' || selector === '.rt-chat-tutorial-mode-wrap') return null;
                return null;
            }
            querySelector() { return null; }
            querySelectorAll() { return []; }
            appendChild() {}
            remove() {}
            focus() {}
            blur() {}
            setSelectionRange() {}
        }
        class StubHtmlElement extends StubElement {}
        class StubButtonElement extends StubHtmlElement {
            constructor(opts) { super('button', opts); }
        }
        class StubTextAreaElement extends StubHtmlElement {
            constructor(opts) { super('textarea', opts); }
        }

        function decodeAttr(value) {
            return String(value).replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
        }

        let parsedMsgControls = [];
        let parsedEditor = null;
        const messagesBox = new StubHtmlElement('div', { id: 'rt-tutorial-messages' });
        let rawMessagesHtml = '';
        Object.defineProperty(messagesBox, 'innerHTML', {
            get() { return rawMessagesHtml; },
            set(html) {
                rawMessagesHtml = String(html);
                parsedMsgControls = [];
                parsedEditor = null;
                const btnRe = /<button\b([^>]*)>/gi;
                for (const match of rawMessagesHtml.matchAll(btnRe)) {
                    const attrs = match[1];
                    const actionMatch = attrs.match(/data-rt-msg-action="([^"]*)"/);
                    if (!actionMatch) continue;
                    const idxMatch = attrs.match(/data-msg-index="([^"]*)"/);
                    const classMatch = attrs.match(/class="([^"]*)"/);
                    const classes = classMatch ? classMatch[1].split(/\s+/).filter(Boolean) : [];
                    parsedMsgControls.push(new StubButtonElement({
                        classes,
                        disabled: /\bdisabled\b/.test(attrs),
                        dataset: {
                            rtMsgAction: actionMatch[1],
                            ...(idxMatch ? { msgIndex: idxMatch[1] } : {}),
                        },
                    }));
                }
                const textareaMatch = rawMessagesHtml.match(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/i);
                if (textareaMatch) {
                    const attrs = textareaMatch[1];
                    parsedEditor = {
                        textarea: new StubTextAreaElement({
                            classes: ['rt-tutorial-msg-edit-input'],
                            value: decodeAttr(textareaMatch[2]),
                            disabled: /\bdisabled\b/.test(attrs),
                        }),
                        saveBtn: parsedMsgControls.find(b => b.dataset.rtMsgAction === 'save-edit') || null,
                        cancelBtn: parsedMsgControls.find(b => b.dataset.rtMsgAction === 'cancel-edit') || null,
                    };
                }
            },
        });
        messagesBox.querySelector = (selector) => {
            if (selector === '.rt-tutorial-msg-editor') {
                if (!parsedEditor) return null;
                const editorEl = new StubHtmlElement('div', { classes: ['rt-tutorial-msg-editor'] });
                editorEl.querySelector = (childSelector) => messagesBox.querySelector(childSelector);
                return editorEl;
            }
            if (selector === '.rt-tutorial-msg-edit-input') return parsedEditor?.textarea || null;
            if (selector === '.rt-tutorial-msg-edit-save') return parsedEditor?.saveBtn || null;
            if (selector === '.rt-tutorial-msg-edit-cancel') return parsedEditor?.cancelBtn || null;
            if (selector === '#rt-companion-run-status') return null;
            return null;
        };
        messagesBox.querySelectorAll = (selector) => {
            if (selector === '.rt-tutorial-msg-action-btn') {
                return parsedMsgControls.filter(b => b.classList.contains('rt-tutorial-msg-action-btn'));
            }
            return [];
        };

        const staticNodes = new Map([
            ['#rt-tutorial-view', new StubHtmlElement('div', { id: 'rt-tutorial-view' })],
            ['#rpg-tracker-help-btn', new StubButtonElement({ id: 'rpg-tracker-help-btn' })],
            ['#rt-tutorial-back', new StubButtonElement({ id: 'rt-tutorial-back' })],
            ['#rt-chat-detach-btn', new StubButtonElement({ id: 'rt-chat-detach-btn' })],
            ['#rt-tutorial-clear', new StubButtonElement({ id: 'rt-tutorial-clear' })],
            ['#rt-tutorial-send', new StubButtonElement({ id: 'rt-tutorial-send' })],
            ['#rt-tutorial-input', new StubTextAreaElement({ id: 'rt-tutorial-input' })],
            ['#rt-tutorial-lookback', new StubHtmlElement('input', { id: 'rt-tutorial-lookback' })],
            ['#rt-tutorial-lookback-all', new StubHtmlElement('input', { id: 'rt-tutorial-lookback-all' })],
            ['#rt-panel-mode-tracker', new StubButtonElement({ id: 'rt-panel-mode-tracker' })],
            ['#rt-panel-mode-agent', new StubButtonElement({ id: 'rt-panel-mode-agent' })],
            ['#rt-adventure-companion-header', new StubHtmlElement('div', { id: 'rt-adventure-companion-header' })],
            ['#rt-chat-tutorial-mode', new StubHtmlElement('input', { id: 'rt-chat-tutorial-mode' })],
            ['#rt-chat-tutorial-info-btn', new StubButtonElement({ id: 'rt-chat-tutorial-info-btn' })],
            ['#rt-chat-tutorial-info', new StubHtmlElement('div', { id: 'rt-chat-tutorial-info' })],
            ['#rt-chat-gear-btn', new StubButtonElement({ id: 'rt-chat-gear-btn' })],
            ['#rt-chat-gear-menu', new StubHtmlElement('div', { id: 'rt-chat-gear-menu' })],
            ['#rt-chat-inject-lore', new StubHtmlElement('input', { id: 'rt-chat-inject-lore' })],
            ['#rt-chat-inject-memo', new StubHtmlElement('input', { id: 'rt-chat-inject-memo' })],
            ['#rt-chat-inject-map', new StubHtmlElement('input', { id: 'rt-chat-inject-map' })],
            ['#rpg-tracker-memo', new StubHtmlElement('textarea', { id: 'rpg-tracker-memo' })],
            ['#rpg-tracker-render', new StubHtmlElement('div', { id: 'rpg-tracker-render' })],
            ['#rpg-tracker-delta', new StubHtmlElement('div', { id: 'rpg-tracker-delta' })],
            ['#rpg-tracker-prompt-bar', new StubHtmlElement('div', { id: 'rpg-tracker-prompt-bar' })],
            ['#rt-panel-tracker-pane', new StubHtmlElement('div', { id: 'rt-panel-tracker-pane' })],
            ['#rt-panel-agent-pane', new StubHtmlElement('div', { id: 'rt-panel-agent-pane' })],
            ['#rt-header-face-tracker', new StubHtmlElement('div', { id: 'rt-header-face-tracker' })],
            ['#rt-header-face-agent', new StubHtmlElement('div', { id: 'rt-header-face-agent' })],
            ['#companion-thinking-container', new StubHtmlElement('div', { id: 'companion-thinking-container', classes: ['companion-thinking-indicator', 'hidden'] })],
            ['#companion-cancel-btn', new StubButtonElement({ id: 'companion-cancel-btn', classes: ['companion-cancel-btn'] })],
            ['#companion-error-container', new StubHtmlElement('div', { id: 'companion-error-container', classes: ['companion-thinking-indicator', 'is-error', 'hidden'] })],
            ['#rt-tutorial-messages', messagesBox],
        ]);
        const panel = new StubHtmlElement('div', { id: 'rpg-tracker-panel' });
        panel.querySelector = (selector) => {
            if (staticNodes.has(selector)) return staticNodes.get(selector);
            return messagesBox.querySelector(selector);
        };
        panel.querySelectorAll = (selector) => {
            if (selector === '#rt-panel-mode-tracker, #rt-panel-mode-agent') {
                return [staticNodes.get('#rt-panel-mode-tracker'), staticNodes.get('#rt-panel-mode-agent')];
            }
            return [];
        };

        const docListeners = [];
        vi.stubGlobal('Element', StubElement);
        vi.stubGlobal('HTMLElement', StubHtmlElement);
        vi.stubGlobal('HTMLButtonElement', StubButtonElement);
        vi.stubGlobal('HTMLTextAreaElement', StubTextAreaElement);
        vi.stubGlobal('HTMLInputElement', StubHtmlElement);
        vi.stubGlobal('requestAnimationFrame', () => {});
        vi.stubGlobal('window', { matchMedia: () => ({ matches: false }), addEventListener: vi.fn() });
        vi.stubGlobal('document', {
            getElementById: (id) => (id === 'rpg-tracker-panel' ? panel : null),
            createElement: (tag) => new StubHtmlElement(tag),
            addEventListener: (type, fn) => docListeners.push({ type, fn }),
        });
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ run: null }) }));

        return {
            panel,
            messagesBox,
            getActionButtons: () => parsedMsgControls,
            getEditor: () => parsedEditor,
        };
    }

    it('edits a user message and preserves sibling messages and unknown fields', async () => {
        wireCommitPersistence();
        state.campaigns.alpha = {
            adventureCompanion: {
                extraFlag: 'keep-me',
                history: [
                    { role: 'user', content: 'Original user question', ts: 111 },
                    { role: 'assistant', content: 'Companion reply' },
                ],
            },
        };
        const companion = await import('../adventure-companion.js');
        const ok = await companion.editAdventureCompanionMessage(0, '  Edited user question  ');
        expect(ok).toBe(true);
        expect(state.clear).toHaveBeenCalledWith(
            {
                adventureCompanion: {
                    extraFlag: 'keep-me',
                    history: [
                        { role: 'user', content: 'Edited user question', ts: 111 },
                        { role: 'assistant', content: 'Companion reply' },
                    ],
                },
            },
            { chatId: 'alpha', component: 'companion', expectedRevision: 3 },
        );
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([
            { role: 'user', content: 'Edited user question' },
            { role: 'assistant', content: 'Companion reply' },
        ]);
    });

    it('edits an assistant (Adventure Companion) message while preserving role', async () => {
        wireCommitPersistence();
        state.campaigns.alpha = {
            adventureCompanion: {
                history: [
                    { role: 'user', content: 'Any advice?' },
                    { role: 'assistant', content: 'Old companion advice' },
                ],
            },
        };
        const companion = await import('../adventure-companion.js');
        const ok = await companion.editAdventureCompanionMessage(1, 'Refined companion advice');
        expect(ok).toBe(true);
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([
            { role: 'user', content: 'Any advice?' },
            { role: 'assistant', content: 'Refined companion advice' },
        ]);
    });

    it('rejects empty edits without committing', async () => {
        state.campaigns.alpha = {
            adventureCompanion: { history: [{ role: 'user', content: 'Keep me' }] },
        };
        const companion = await import('../adventure-companion.js');
        const ok = await companion.editAdventureCompanionMessage(0, '   \n\t  ');
        expect(ok).toBe(false);
        expect(state.clear).not.toHaveBeenCalled();
        expect(toastr.warning).toHaveBeenCalledWith('Message cannot be empty. Delete the message instead.', 'CHAT');
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([{ role: 'user', content: 'Keep me' }]);
    });

    it('rejects oversized edits exceeding the transcript byte limit without truncating history', async () => {
        state.campaigns.alpha = {
            adventureCompanion: {
                history: [
                    { role: 'user', content: 'Earlier message' },
                    { role: 'assistant', content: 'Reply' },
                ],
            },
        };
        const companion = await import('../adventure-companion.js');
        const ok = await companion.editAdventureCompanionMessage(1, 'x'.repeat(512 * 1024));
        expect(ok).toBe(false);
        expect(state.clear).not.toHaveBeenCalled();
        expect(toastr.error).toHaveBeenCalledWith('Edited message exceeds the Companion transcript size limit.', 'CHAT');
        expect(companion.getAdventureCompanionSnapshot().history).toHaveLength(2);
    });

    it('fails closed on revision conflict or rejected edit commit without mutating history', async () => {
        state.campaigns.alpha = {
            adventureCompanion: { history: [{ role: 'assistant', content: 'Original' }] },
        };
        const companion = await import('../adventure-companion.js');
        // Stale revision mismatch before write
        state.revision = 4;
        await expect(companion.editAdventureCompanionMessage(0, 'Changed', { expectedRevision: 3 })).resolves.toBe(false);
        expect(state.clear).not.toHaveBeenCalled();
        expect(toastr.error).toHaveBeenCalledWith('Companion transcript changed. Reopen the editor before saving.', 'CHAT');

        // Rejected write on current revision
        state.clear.mockRejectedValueOnce(new Error('Companion in progress'));
        await expect(companion.editAdventureCompanionMessage(0, 'Changed', { expectedRevision: 4 })).resolves.toBe(false);
        expect(toastr.error).toHaveBeenCalledWith('Companion in progress', 'CHAT');
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([{ role: 'assistant', content: 'Original' }]);
    });

    it('deletes user and assistant messages and clears to empty when deleting the last message', async () => {
        wireCommitPersistence();
        state.campaigns.alpha = {
            adventureCompanion: {
                history: [
                    { role: 'user', content: 'First' },
                    { role: 'assistant', content: 'Second' },
                ],
            },
        };
        const companion = await import('../adventure-companion.js');
        expect(await companion.deleteAdventureCompanionMessage(0)).toBe(true);
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([
            { role: 'assistant', content: 'Second' },
        ]);
        expect(await companion.deleteAdventureCompanionMessage(0)).toBe(true);
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([]);
        expect(state.clear).toHaveBeenLastCalledWith(
            { adventureCompanion: { history: [] } },
            { chatId: 'alpha', component: 'companion', expectedRevision: 4 },
        );
    });

    it('fails closed when delete commit rejects', async () => {
        state.campaigns.alpha = {
            adventureCompanion: { history: [{ role: 'user', content: 'Survives' }] },
        };
        state.clear.mockRejectedValueOnce(new Error('Delete rejected'));
        const companion = await import('../adventure-companion.js');
        expect(await companion.deleteAdventureCompanionMessage(0)).toBe(false);
        expect(toastr.error).toHaveBeenCalledWith('Delete rejected', 'CHAT');
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([{ role: 'user', content: 'Survives' }]);
    });

    it('renders edit/delete controls per message (not welcome) and wires inline edit, cancel, save, and delete', async () => {
        wireCommitPersistence();
        const dom = createCompanionDomFixture();
        state.campaigns.alpha = {
            adventureCompanion: {
                history: [
                    { role: 'user', content: 'Hello <script>x</script>' },
                    { role: 'assistant', content: 'Welcome back, adventurer.' },
                ],
            },
        };
        const companion = await import('../adventure-companion.js');
        companion.bindAdventureCompanion(dom.panel);
        companion.openAdventureCompanion();

        // Both user and assistant messages render edit & delete controls
        let buttons = dom.getActionButtons();
        expect(buttons.map(b => [b.dataset.rtMsgAction, b.dataset.msgIndex])).toEqual([
            ['edit', '0'],
            ['delete', '0'],
            ['edit', '1'],
            ['delete', '1'],
        ]);

        // Click edit on assistant message (index 1)
        const editBotBtn = buttons[2];
        dom.messagesBox.dispatch('click', { target: editBotBtn });
        let editor = dom.getEditor();
        expect(editor).not.toBeNull();
        expect(editor.textarea.value).toBe('Welcome back, adventurer.');

        // Escape cancels editing without committing
        dom.messagesBox.dispatch('keydown', { target: editor.textarea, key: 'Escape' });
        expect(dom.getEditor()).toBeNull();
        expect(state.clear).not.toHaveBeenCalled();

        // Click edit on user message (index 0) and verify escaped draft content
        buttons = dom.getActionButtons();
        dom.messagesBox.dispatch('click', { target: buttons[0] });
        editor = dom.getEditor();
        expect(editor.textarea.value).toBe('Hello <script>x</script>');

        // Empty input disables Save; non-empty enables Save
        editor.textarea.value = '   ';
        dom.messagesBox.dispatch('input', { target: editor.textarea });
        expect(editor.saveBtn.disabled).toBe(true);

        editor.textarea.value = 'Updated user prompt';
        dom.messagesBox.dispatch('input', { target: editor.textarea });
        expect(editor.saveBtn.disabled).toBe(false);

        // Save commits the edited message and restores normal transcript view
        dom.messagesBox.dispatch('click', { target: editor.saveBtn });
        await vi.waitFor(() => expect(state.clear).toHaveBeenCalledTimes(1));
        expect(dom.getEditor()).toBeNull();
        expect(companion.getAdventureCompanionSnapshot().history[0].content).toBe('Updated user prompt');

        // Delete assistant message (index 1) via button click
        buttons = dom.getActionButtons();
        dom.messagesBox.dispatch('click', { target: buttons[3] });
        await vi.waitFor(() => expect(state.clear).toHaveBeenCalledTimes(2));
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([
            { role: 'user', content: 'Updated user prompt' },
        ]);

        // Delete remaining user message -> welcome view has no message action buttons
        buttons = dom.getActionButtons();
        dom.messagesBox.dispatch('click', { target: buttons[1] });
        await vi.waitFor(() => expect(state.clear).toHaveBeenCalledTimes(3));
        expect(dom.getActionButtons()).toEqual([]);
        expect(dom.messagesBox.innerHTML).toContain('rt-tutorial-welcome');
    });

    it('runs temporary in-memory Companion conversations when no chat is active and resets when returning from a chat', async () => {
        state.chatState = 'unloaded';
        state.chatId = '';
        state.campaigns.alpha = { adventureCompanion: { history: [{ role: 'user', content: 'Saved alpha' }] } };
        const dom = createCompanionDomFixture();
        const startedBodies = [];
        vi.stubGlobal('fetch', vi.fn(async (url, init) => {
            if (url === '/csrf-token') return Response.json({ token: 'companion-token' });
            if (url === '/api/multihog/utility/start') {
                startedBodies.push(JSON.parse(init.body));
                return { ok: true, json: async () => ({ runId: `temp-run-${startedBodies.length}` }) };
            }
            if (url.startsWith('/api/multihog/utility/temp-run-')) {
                return { ok: true, json: async () => ({
                    id: url.split('/').pop(),
                    status: 'succeeded',
                    output: { content: `Temporary reply ${startedBodies.length}` },
                }) };
            }
            return { ok: true, json: async () => ({ run: null }) };
        }));

        const companion = await import('../adventure-companion.js');
        companion.bindAdventureCompanion(dom.panel);
        companion.openAdventureCompanion();
        expect(dom.messagesBox.innerHTML).toContain('Temporary mode');

        const input = dom.panel.querySelector('#rt-tutorial-input');
        input.value = 'Hello in limbo';
        dom.panel.querySelector('#rt-tutorial-send').dispatch('click');
        await vi.waitFor(() => expect(companion.getAdventureCompanionSnapshot().history).toEqual([
            { role: 'user', content: 'Hello in limbo' },
            { role: 'assistant', content: 'Temporary reply 1' },
        ]));
        expect(startedBodies[0]).toMatchObject({ scope: 'global', chatId: null, intent: { kind: 'companion-turn', text: 'Hello in limbo', history: [] } });
        expect(state.clear).not.toHaveBeenCalled();

        // Temporary messages can be edited and deleted in memory without committing to SQLite.
        expect(await companion.editAdventureCompanionMessage(0, 'Edited limbo')).toBe(true);
        expect(companion.getAdventureCompanionSnapshot().history[0].content).toBe('Edited limbo');
        expect(await companion.deleteAdventureCompanionMessage(1)).toBe(true);
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([{ role: 'user', content: 'Edited limbo' }]);
        expect(state.clear).not.toHaveBeenCalled();

        // Visiting a loaded chat loads its saved transcript; returning to limbo starts empty again.
        state.chatState = 'loaded';
        state.chatId = 'alpha';
        companion.loadAdventureCompanionForChat('alpha');
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([{ role: 'user', content: 'Saved alpha' }]);

        state.chatState = 'unloaded';
        state.chatId = '';
        companion.loadAdventureCompanionForChat(null);
        expect(companion.getAdventureCompanionSnapshot().history).toEqual([]);
        expect(dom.messagesBox.innerHTML).toContain('rt-tutorial-welcome');
    });

    it('toggles the persistent thinking pill without recreating it and wires #companion-cancel-btn to abort', async () => {
        state.chatState = 'unloaded';
        state.chatId = '';
        const dom = createCompanionDomFixture();
        const thinkingEl = dom.panel.querySelector('#companion-thinking-container');
        const cancelBtn = dom.panel.querySelector('#companion-cancel-btn');
        let aborted = false;
        vi.stubGlobal('fetch', vi.fn(async (url) => {
            if (url === '/csrf-token') return Response.json({ token: 'companion-token' });
            if (url === '/api/multihog/utility/start') return { ok: true, json: async () => ({ runId: 'run-pill-1' }) };
            if (url === '/api/multihog/utility/run-pill-1/abort') { aborted = true; return { ok: true, json: async () => ({ aborted: true }) }; }
            if (url === '/api/multihog/utility/run-pill-1') {
                return { ok: true, json: async () => ({ id: 'run-pill-1', status: aborted ? 'cancelled' : 'running' }) };
            }
            return { ok: true, json: async () => ({ run: null }) };
        }));

        const companion = await import('../adventure-companion.js');
        companion.bindAdventureCompanion(dom.panel);
        companion.openAdventureCompanion();
        expect(thinkingEl.classList.contains('hidden')).toBe(true);

        dom.panel.querySelector('#rt-tutorial-input').value = 'Test thinking pill';
        dom.panel.querySelector('#rt-tutorial-send').dispatch('click');

        await vi.waitFor(() => expect(thinkingEl.classList.contains('hidden')).toBe(false));
        expect(dom.panel.querySelector('#companion-thinking-container')).toBe(thinkingEl);

        cancelBtn.dispatch('click');
        await vi.waitFor(() => expect(aborted).toBe(true));
        await vi.waitFor(() => expect(thinkingEl.classList.contains('hidden')).toBe(true));
    });
});
