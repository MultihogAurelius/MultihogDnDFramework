import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
import { createRouterViewRenderer, formatRouterLogTime } from '../src/ui/panel/panel-router-view.js';
import { escapeHtml } from '../memo-processor.js';
import { stripDungeonMapSection } from '../dungeon-reality.js';
import { readFileSync } from 'node:fs';

afterEach(() => {
    globalThis.SillyTavern = {
        getContext: () => ({ extensionSettings: {}, chatId: 'vitest-chat' }),
    };
});

describe('panel router view', () => {
    it('renders real server numeric timestamps without sacrificing active-key controls', async () => {
        const time = Date.UTC(2026, 9, 28, 17, 36);
        const keys = { style: {}, innerHTML: '', querySelectorAll: () => [] }, log = { innerHTML: '' }, tokens = {};
        const reportError = vi.fn();
        const render = createRouterViewRenderer({
            agentPanel: { querySelector: selector => ({ '#rt-agent-router-active-keys': keys, '#rt-agent-router-log': log, '#rt-agent-active-tokens': tokens }[selector] || null) },
            inspect: async () => ({ scopeState: { value: { activeRouterKeys: ['NPC:1'], routerLog: [{ time, reason: '<server result>' }] } },
                entries: [{ id: 'NPC:1', book: 'NPCs', entry: { content: 'Captain', comment: 'Sera', key: ['Sera'] } }] }),
            isCurrent: () => true, readStatus: () => ({}), escapeHtml, refreshScene: vi.fn(), refreshManifest: vi.fn(), reportError,
        });
        expect(await render()).toEqual({ ok: true });
        expect(keys.innerHTML).toContain('data-key="NPC:1"'); expect(tokens.textContent).toBe('(~2t)');
        expect(log.innerHTML).toContain(new Date(time).toLocaleString()); expect(log.innerHTML).toContain('&lt;server result&gt;');
        expect(reportError).not.toHaveBeenCalled();
        expect(formatRouterLogTime('Existing label')).toBe('Existing label');
        for (const value of [null, {}, NaN, Infinity, 1e30]) expect(formatRouterLogTime(value)).toBe('');
    });
    it('is returned by its panel owner and injected into chat loading, not stored in shared runtime state', () => {
        const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
        const builder = read('../src/ui/panel/panel-builder.js');
        const loader = read('../src/features/chat/chat-state-loader.js');
        const entry = read('../index.js');
        const runtime = read('../src/app/runtime-state.js');
        for (const source of [builder, loader, entry, runtime]) expect(source).not.toContain('runtimeState.renderRouterUI');
        expect(runtime).not.toContain('renderRouterUI:');
        expect(builder).toContain('return Object.freeze({ renderRouter, refreshSchedules()');
        expect(builder).not.toContain('runtimeState.refreshSchedules');
        expect(loader).toContain('void renderRouter();');
        expect(entry).toContain('renderRouter: () => trackerPanel?.renderRouter()');
    });
    it('does not use mutable settings, snapshot writes or runtime-global rendering', () => {
        const source = readFileSync(new URL('../src/ui/panel/panel-router-view.js', import.meta.url), 'utf8');
        for (const obsolete of ['getSettings', 'runtimeState', 'persistLorebookScopeState', 'setLorebookEntryPinned']) expect(source).not.toContain(obsolete);
    });
    it('cannot paint an older read over a newer scope, and displays failed reads as unavailable', async () => {
        const keys = { style: {}, innerHTML: '', textContent: '', querySelectorAll: () => [] }, log = { innerHTML: '' }, tokens = { textContent: '' };
        const inspect = vi.fn(), reportError = vi.fn(); let finish;
        const render = createRouterViewRenderer({ agentPanel: { querySelector: selector => ({
            '#rt-agent-router-active-keys': keys, '#rt-agent-router-log': log, '#rt-agent-active-tokens': tokens,
        }[selector] || null) }, escapeHtml: String, inspect, isCurrent: () => true, readStatus: () => ({}),
            refreshScene: vi.fn(), refreshManifest: vi.fn(), reportError });
        inspect.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = render(); inspect.mockResolvedValueOnce({ scopeState: { value: {} }, entries: [] }); await render();
        const current = keys.innerHTML; finish({ scopeState: { value: { activeRouterKeys: ['NPC:9'] } }, entries: [] }); await pending;
        expect(keys.innerHTML).toBe(current);
        inspect.mockRejectedValueOnce(new Error('Scope unavailable'));
        expect(await render()).toMatchObject({ ok: false }); expect(tokens.textContent).toBe('(unavailable)');
        expect(keys.textContent).toContain('unavailable'); expect(reportError).toHaveBeenCalledOnce();
    });
    it('pins through an inspected intent, waits for acknowledgement, and suppresses overlapping actions', async () => {
        let click, finish;
        const button = { disabled: false, getAttribute: () => 'NPC:1', addEventListener: (_event, handler) => { click = handler; } };
        const keys = { style: {}, innerHTML: '', querySelectorAll: selector => selector === '.rt-router-pin-key' ? [button] : [] };
        const view = { scopeState: { value: { activeRouterKeys: ['NPC:1'] } }, entries: [{ id: 'NPC:1', entry: { content: 'Captain', comment: 'Sera' } }] };
        const mutate = vi.fn(() => new Promise(resolve => { finish = resolve; })), refreshManifest = vi.fn(), reportError = vi.fn();
        const render = createRouterViewRenderer({ agentPanel: { querySelector: selector => ({
            '#rt-agent-router-active-keys': keys, '#rt-agent-router-log': {},
        }[selector] || null) }, escapeHtml: String, inspect: async () => view, isCurrent: () => true, readStatus: () => ({}),
            mutate, refreshScene: vi.fn(), refreshManifest, reportError });
        await render(); const pending = click({ currentTarget: button, stopPropagation() {} });
        expect(button.disabled).toBe(true); expect(refreshManifest).not.toHaveBeenCalled();
        await click({ currentTarget: button, stopPropagation() {} }); expect(mutate).toHaveBeenCalledOnce();
        finish({ changed: true }); await pending;
        expect(mutate).toHaveBeenCalledWith(view, { action: 'set-pin', id: 'NPC:1', pinned: true });
        expect(button.disabled).toBe(false); expect(refreshManifest).toHaveBeenCalledWith('set-pin'); expect(reportError).not.toHaveBeenCalled();
    });
    it('renders an empty router state and refreshes the linked World Progression fields', async () => {
        const keys = { innerHTML: '', querySelectorAll: () => [], style: {} };
        const log = { innerHTML: '', style: {} };
        const chevron = { style: {} };
        const tokens = { textContent: '' };
        const lastFired = { textContent: '' };
        const nextFire = { textContent: '' };
        const enabledBadge = { textContent: '', style: {} };
        const elements = new Map([
            ['#rt-agent-router-active-keys', keys],
            ['#rt-agent-router-log', log],
            ['#rt-agent-keys-chevron', chevron],
            ['#rt-agent-active-tokens', tokens],
            ['#rt-agent-world-last-fired', lastFired],
            ['#rt-agent-world-next-fire', nextFire],
            ['#rt-agent-world-enabled-badge', enabledBadge],
        ]);
        const settings = {
            activeRouterKeys: [],
            routerLog: [],
            worldProgressionEnabled: true,
            worldProgressionIntervalHours: 24,
            worldProgressionLastFiredPeriodLabel: '',
            currentMemo: '',
        };
        const refreshImmersionView = vi.fn().mockResolvedValue(undefined);
        globalThis.SillyTavern = {
            getContext: () => ({ loadWorldInfo: vi.fn() }),
        };

        const render = createRouterViewRenderer({
            agentPanel: { querySelector: (selector) => elements.get(selector) || null },
            escapeHtml: (value) => String(value),
            extractCurrentTimeStr: () => '',
            formatInWorldTime: () => '',
            inspect: async () => ({ scopeState: { value: settings }, entries: [] }),
            isCurrent: () => true,
            readStatus: () => settings,
            refreshScene: refreshImmersionView,
            refreshManifest: vi.fn(),
            parseInWorldTime: () => null,
            saveSettings: vi.fn(),
        });

        await render();

        expect(keys.innerHTML).toContain('None');
        expect(log.innerHTML).toContain('No logs yet');
        expect(tokens.textContent).toBe('(~0t)');
        expect(lastFired.textContent).toBe('Never');
        expect(enabledBadge.textContent).toBe('ON');
        expect(refreshImmersionView).toHaveBeenCalledOnce();
    });

    it('excludes stored MAP attachments from the displayed active token total', async () => {
        const keys = { innerHTML: '', querySelectorAll: () => [], style: {} };
        const log = { innerHTML: '', style: {} };
        const tokens = { textContent: '' };
        const elements = new Map([
            ['#rt-agent-router-active-keys', keys],
            ['#rt-agent-router-log', log],
            ['#rt-agent-active-tokens', tokens],
        ]);
        const content = `[CORE]\nA compact location premise.\n[/CORE]\n\n[MAP]\n${'private-map-data '.repeat(200)}\n[/MAP]`;
        const settings = {
            activeRouterKeys: ['LOC:7'],
            pinnedRouterKeys: [],
            keywordActivatedKeys: [],
            routerLog: [],
            worldProgressionEnabled: false,
        };
        const render = createRouterViewRenderer({
            agentPanel: { querySelector: (selector) => elements.get(selector) || null },
            escapeHtml: (value) => String(value),
            extractCurrentTimeStr: () => '',
            formatInWorldTime: () => '',
            isCurrent: () => true,
            readStatus: () => settings,
            refreshScene: vi.fn(),
            refreshManifest: vi.fn(),
            parseInWorldTime: () => null,
            saveSettings: vi.fn(),
            inspect: vi.fn().mockResolvedValue({ scopeState: { value: settings }, entries: [{
                id: 'LOC:7',
                entry: { uid: 7, key: ['Old Keep'], comment: 'Old Keep', content },
            }] }),
        });

        await render();

        const expected = Math.round(stripDungeonMapSection(content).length / 4);
        expect(tokens.textContent).toBe(`(~${expected}t)`);
        expect(expected).toBeLessThan(Math.round(content.length / 4));
    });
});
