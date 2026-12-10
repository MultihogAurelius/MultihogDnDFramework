vi.mock('../src/ui/panel/campaign-records-controller.js', () => ({ refreshCampaignRecordsView: vi.fn(async () => {}) }));
vi.mock('../../../multihog/cyoa-settings-dialog.js', () => ({ showCyoaSettingsPopup: vi.fn() }));
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: vi.fn() }));
vi.mock('../../../popup.js', () => ({ callGenericPopup: async () => 'cropped', POPUP_TYPE: { CROP: 5 } }));
const portraits = vi.hoisted(() => ({ capture: vi.fn(), refresh: vi.fn(), quickStart: vi.fn() }));
vi.mock('../../../multihog/tracker-view.js', () => ({ refreshRenderedView: portraits.refresh, syncMemoView: vi.fn() }));
vi.mock('../quickstart.js', () => ({ bindQuickStartEvents: portraits.quickStart }));
vi.mock('../src/ui/game-master-card.js', () => ({ createOrSelectGameMasterCard: vi.fn() }));
vi.mock('../character-creator.js', () => ({ handleCharacterCreatorGenerate: vi.fn(), showCharacterRollPanel: vi.fn() }));
vi.mock('../adventure-companion.js', () => ({ openAdventureCompanion: vi.fn() }));
vi.mock('../game-systems.js', () => ({ openSystemPromptControlRoom: vi.fn() }));
vi.mock('../ui-editors.js', () => ({ handleCategorySettings: vi.fn() }));
vi.mock('../../../multihog/visual-settings-dialogs.js', () => ({ showPortraitSettingsMenu: vi.fn() }));
vi.mock('../src/ui/panel/panel-scene-view.js', () => ({ resetSceneView: vi.fn(), syncAgentImmersionUi: vi.fn(), refreshImmersionView: vi.fn() }));
vi.mock('../portraits.js', () => ({ capturePortraitReferenceEditor: portraits.capture }));
import { sectionPages } from '../../../multihog/tracker-render-state.js';
import { readFileSync } from 'node:fs';
import { bindRenderedCardEvents } from '../src/ui/panel/card-events.js';
import { createDetachedPanel } from '../src/ui/panel/detached-panel.js';

describe('card event feature owners', () => {
    beforeEach(() => { vi.clearAllMocks(); });
    it('captures the immutable actor before reading a dropped file and awaits approval', async () => {
        const events = {}, order = [];
        const editor = { apply: vi.fn(async () => { order.push('saved'); }) };
        portraits.capture.mockImplementation((name, selector) => { order.push('capture'); return editor; });
        const container = { closest: () => ({ dataset: { entityName: 'Sera', visualKind: 'actor', actorId: 'actor-uuid' } }),
            classList: { add() {}, remove() {} }, addEventListener: (name, handler) => { events[name] = handler; } };
        portraits.refresh.mockImplementation(() => order.push('refresh'));
        vi.stubGlobal('FileReader', class {
            readAsDataURL() { order.push('read'); this.onload({ target: { result: 'data:image/png;base64,AQID' } }); }
        });
        globalThis.document = { addEventListener() {}, removeEventListener() {} };
        try {
            bindRenderedCardEvents({ querySelector: () => null, querySelectorAll: selector => selector === '.rt-entity-portrait-container' ? [container] : [],
                addEventListener() {}, contains: () => false }, '');
            await events.drop({ preventDefault() {}, stopPropagation() {}, dataTransfer: { files: [{ type: 'image/png' }] } });
            expect(portraits.capture).toHaveBeenCalledWith('Sera', { kind: 'actor', actorId: 'actor-uuid' });
            expect(order).toEqual(['capture', 'read', 'saved', 'refresh']);
            expect(editor.apply).toHaveBeenCalledWith('cropped');
        } finally { delete globalThis.document; vi.unstubAllGlobals(); }
    });
    it('loads extracted UI modules without loading the application entry point', () => {
        expect(typeof bindRenderedCardEvents).toBe('function');
        expect(typeof createDetachedPanel).toBe('function');
    });

    it('owns one deselection listener per document across repeated card renders', () => {
        const deselect = vi.fn();
        const firstDocument = { addEventListener: vi.fn(), removeEventListener: vi.fn(),
            querySelectorAll: () => [{ classList: { remove: deselect } }] };
        const secondDocument = { ...firstDocument, addEventListener: vi.fn(), removeEventListener: vi.fn() };
        const root = { querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
        vi.stubGlobal('document', firstDocument);
        try {
            bindRenderedCardEvents(root, ''); bindRenderedCardEvents(root, '');
            expect(firstDocument.addEventListener).toHaveBeenCalledOnce();
            const listener = firstDocument.addEventListener.mock.calls[0][1];
            listener({ target: { closest: () => ({}) } }); expect(deselect).not.toHaveBeenCalled();
            listener({ target: { closest: () => null } }); expect(deselect).toHaveBeenCalledWith('active');
            vi.stubGlobal('document', secondDocument); bindRenderedCardEvents(root, '');
            expect(firstDocument.removeEventListener).toHaveBeenCalledWith('click', listener);
            expect(secondDocument.addEventListener).toHaveBeenCalledOnce();
        } finally { vi.unstubAllGlobals(); }
    });

    it('binds Quick Start directly through its feature owner', () => {

        const root = {
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: () => {},
            contains: () => false,
        };

        globalThis.document = { addEventListener: () => {}, removeEventListener() {} };
        bindRenderedCardEvents(root, '');
        expect(portraits.quickStart).toHaveBeenCalledExactlyOnceWith(root);
        delete globalThis.document;
    });

    it('imports feature owners without an entrypoint action registry or lazy proxy', () => {
        const card = readFileSync(new URL('../src/ui/panel/card-events.js', import.meta.url), 'utf8');
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(card).not.toMatch(/getRuntimeActions|runtime-bridge|from ['"][^'"]*index\.js/);
        expect(index).not.toContain('configureRuntimeActions');
        expect(card).toContain("import { openAdventureCompanion } from '../../../adventure-companion.js'");
    });

    it('renders CHARACTER portraits with visualKind="player" so clicking the PC portrait opens settings without an actorId', async () => {
        const renderer = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8');
        expect(renderer).toContain("wrapEntityHtml(entityName, html, (renderType === 'CHARACTER' || tag === 'CHARACTER') ? 'player' : 'actor')");
        const { showPortraitSettingsMenu } = await import('../../../multihog/visual-settings-dialogs.js');
        const events = {};
        const container = {
            closest: () => ({ dataset: { entityName: 'Hero', visualKind: 'player', actorId: '' } }),
            classList: { add() {}, remove() {} },
            addEventListener: (name, handler) => { events[name] = handler; },
        };
        globalThis.document = { addEventListener() {}, removeEventListener() {} };
        try {
            bindRenderedCardEvents({
                querySelector: () => null,
                querySelectorAll: selector => selector === '.rt-entity-portrait-container' ? [container] : [],
                addEventListener() {},
                contains: () => false,
            }, '');
            await events.click({ stopPropagation() {} });
            expect(showPortraitSettingsMenu).toHaveBeenCalledWith('Hero', expect.any(Function), null, { actorId: '', kind: 'player' });

            const enemyEvents = {};
            const enemyContainer = {
                closest: () => ({ dataset: { entityName: 'Street Thug', visualKind: 'actor', actorId: '' } }),
                classList: { add() {}, remove() {} },
                addEventListener: (name, handler) => { enemyEvents[name] = handler; },
            };
            bindRenderedCardEvents({
                querySelector: () => null,
                querySelectorAll: selector => selector === '.rt-entity-portrait-container' ? [enemyContainer] : [],
                addEventListener() {},
                contains: () => false,
            }, '');
            await enemyEvents.click({ stopPropagation() {} });
            expect(showPortraitSettingsMenu).toHaveBeenCalledWith('Street Thug', expect.any(Function), null, { actorId: '', kind: 'actor' });
        } finally {
            delete globalThis.document;
        }
    });

    it('provides one shared page-state object for rendered-card views', () => {
        sectionPages.testPage = 3;
        expect(sectionPages.testPage).toBe(3);
        delete sectionPages.testPage;
    });
});
