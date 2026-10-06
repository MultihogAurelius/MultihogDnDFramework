import { describe, expect, it } from 'vitest';
import {
    configureRuntimeActions,
    refreshRenderedView,
    sectionPages,
} from '../src/app/runtime-bridge.js';
import { bindRenderedCardEvents } from '../src/ui/panel/card-events.js';
import { createDetachedPanel } from '../src/ui/panel/detached-panel.js';

describe('runtime bridge', () => {
    it('loads extracted UI modules without loading the application entry point', () => {
        expect(typeof bindRenderedCardEvents).toBe('function');
        expect(typeof createDetachedPanel).toBe('function');
    });

    it('binds the card-event module through configured runtime actions', () => {
        const quickStartCalls = [];
        const connectionCalls = [];
        configureRuntimeActions({
            bindQuickStartEvents: (element) => quickStartCalls.push(element),
            bindCharacterCreationConnectionSettings: (element) => connectionCalls.push(element),
            getPillDeselectHandler: () => null,
            setPillDeselectHandler: () => {},
            getSettings: () => ({}),
        });
        const root = {
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: () => {},
            contains: () => false,
        };

        globalThis.document = { addEventListener: () => {} };
        bindRenderedCardEvents(root, '');
        expect(quickStartCalls).toEqual([root]);
        expect(connectionCalls).toEqual([root]);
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
