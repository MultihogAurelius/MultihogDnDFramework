import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ identity: { chatId: 'A' }, controller: null,
    popup: vi.fn(), describe: vi.fn(), advance: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => mocks.identity,
    getChatViewSignal: () => mocks.controller.signal }));
vi.mock('../../../popup.js', () => ({ callGenericPopup: mocks.popup, POPUP_TYPE: { TEXT: 1 } }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => ({ value: { mapEvolutionIntervalHours: 8 } }) }));
vi.mock('../map-evolution-debug.js', () => ({ MAP_ASSET_KINDS: [], describeEvolutionSandbox: mocks.describe,
    advanceCampaignTime: mocks.advance, currentCampaignTimeLabel: vi.fn(), debugAddAsset: vi.fn(),
    debugClearEvolutionHistory: vi.fn(), debugRedoLastEvolutionPass: vi.fn(), debugRunEvolution: vi.fn(),
    debugSetAsset: vi.fn(), debugSimulateTicks: vi.fn(), debugUndoLastEvolutionPass: vi.fn(), setCampaignTimeLabel: vi.fn() }));

import { openMapEvolutionTestingGround } from '../src/ui/panel/panel-map-evolution-debug.js';

describe('Testing Ground popup owns its campaign view', () => {
    let close, popup;
    beforeEach(() => {
        vi.clearAllMocks();
        popup = undefined;
        const elements = new Map();
        vi.stubGlobal('document', { createElement: () => ({ querySelectorAll: () => [], querySelector(selector) {
            if (!elements.has(selector)) {
                const listeners = new Map();
                const element = { value: '', textContent: '', addEventListener: (name, listener) => listeners.set(name, listener),
                    click: () => listeners.get('click')?.({ target: element }) };
                elements.set(selector, element);
            }
            return elements.get(selector);
        } }) });
        mocks.identity = { chatId: 'A' }; mocks.controller = new AbortController();
        mocks.describe.mockResolvedValue({ sites: [], history: [], timeLabel: '10:00 AM, Day 1' });
        mocks.advance.mockResolvedValue({ ok: false, error: 'fixture failure' });
        mocks.popup.mockImplementation(element => {
            popup = element;
            return new Promise(resolve => { close = resolve; });
        });
    });
    afterEach(() => { close?.(); vi.unstubAllGlobals(); });

    it('dispatches an open view but rejects later actions even after returning to the same chat', async () => {
        const pending = openMapEvolutionTestingGround();
        await vi.waitFor(() => expect(popup).toBeDefined());
        await popup.querySelector('[data-debug-action="advance-day"]').click();
        expect(mocks.advance).toHaveBeenCalledWith(1440);
        mocks.controller.abort();
        mocks.controller = new AbortController();
        await popup.querySelector('[data-debug-action="advance-day"]').click();
        expect(mocks.advance).toHaveBeenCalledTimes(1);
        expect(popup.querySelector('[data-debug="status"]').textContent).toContain('no longer open');
        close(); await pending;
    });

    it('never mounts a popup whose initial scoped read finished after navigation', async () => {
        let release;
        mocks.describe.mockImplementation(() => new Promise(resolve => { release = resolve; }));
        const pending = openMapEvolutionTestingGround();
        mocks.controller.abort(); mocks.identity = { chatId: 'B' };
        release({ sites: [], history: [] });
        await pending;
        expect(mocks.popup).not.toHaveBeenCalled();
    });
});
