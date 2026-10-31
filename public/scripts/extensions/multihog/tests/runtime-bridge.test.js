import { describe, expect, it, vi } from 'vitest';
const portraits = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('../portraits.js', () => ({ capturePortraitReferenceEditor: portraits.capture }));
import {
    configureRuntimeActions,
    refreshRenderedView,
    sectionPages,
} from '../src/app/runtime-bridge.js';
import { bindRenderedCardEvents } from '../src/ui/panel/card-events.js';
import { createDetachedPanel } from '../src/ui/panel/detached-panel.js';

describe('runtime bridge', () => {
    it('captures the immutable actor before reading a dropped file and awaits approval', async () => {
        const events = {}, order = [];
        const editor = { apply: vi.fn(async () => { order.push('saved'); }) };
        portraits.capture.mockImplementation((name, selector) => { order.push('capture'); return editor; });
        const container = { closest: () => ({ dataset: { entityName: 'Sera', visualKind: 'actor', actorId: 'actor-uuid' } }),
            classList: { add() {}, remove() {} }, addEventListener: (name, handler) => { events[name] = handler; } };
        configureRuntimeActions({ bindQuickStartEvents() {},
            refreshRenderedView: () => order.push('refresh'), refreshNpcManifest: async () => {} });
        vi.stubGlobal('FileReader', class {
            readAsDataURL() { order.push('read'); this.onload({ target: { result: 'data:image/png;base64,AQID' } }); }
        });
        globalThis.document = { addEventListener() {}, removeEventListener() {} };
        globalThis.SillyTavern = { getContext: () => ({ callGenericPopup: async () => 'cropped', POPUP_TYPE: { CROP: 4 } }) };
        try {
            bindRenderedCardEvents({ querySelector: () => null, querySelectorAll: selector => selector === '.rt-entity-portrait-container' ? [container] : [],
                addEventListener() {}, contains: () => false }, '');
            await events.drop({ preventDefault() {}, stopPropagation() {}, dataTransfer: { files: [{ type: 'image/png' }] } });
            expect(portraits.capture).toHaveBeenCalledWith('Sera', { kind: 'actor', actorId: 'actor-uuid' });
            expect(order).toEqual(['capture', 'read', 'saved', 'refresh']);
            expect(editor.apply).toHaveBeenCalledWith('cropped');
        } finally { delete globalThis.document; delete globalThis.SillyTavern; vi.unstubAllGlobals(); }
    });
    it('loads extracted UI modules without loading the application entry point', () => {
        expect(typeof bindRenderedCardEvents).toBe('function');
        expect(typeof createDetachedPanel).toBe('function');
    });

    it('owns one deselection listener per document across repeated card renders', () => {
        configureRuntimeActions({ bindQuickStartEvents() {} });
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

    it('binds the card-event module through configured runtime actions', () => {
        const quickStartCalls = [];
        configureRuntimeActions({
            bindQuickStartEvents: (element) => quickStartCalls.push(element),
        });
        const root = {
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: () => {},
            contains: () => false,
        };

        globalThis.document = { addEventListener: () => {}, removeEventListener() {} };
        bindRenderedCardEvents(root, '');
        expect(quickStartCalls).toEqual([root]);
        delete globalThis.document;
    });

    it('delegates feature-module actions to the configured application action', () => {
        const calls = [];
        configureRuntimeActions({
            refreshRenderedView: (...args) => {
                calls.push(args);
                return 'saved';
            },
        });

        expect(refreshRenderedView(true, 250)).toBe('saved');
        expect(calls).toEqual([[true, 250]]);
    });

    it('provides one shared page-state object for rendered-card views', () => {
        sectionPages.testPage = 3;
        expect(sectionPages.testPage).toBe(3);
        delete sectionPages.testPage;
    });
});
