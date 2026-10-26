import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readStateComponent } from '../src/state/sqlite-state-store.js';
import { isTrackerBusy, readRuntimeStatus, renderRuntimeStatus, setTrackerBusy } from '../../../multihog/runtime-status.js';

vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn() }));

function fixture() {
    const nodes = new Map();
    for (const id of ['panel', 'status', 'stop-btn', 'pause-btn', 'pause-banner', 'enable-btn', 'agent']) {
        const classes = new Set(['unrelated']);
        nodes.set('#rpg-tracker-' + id, { style: {}, classList: { toggle(key, value) { if (value) classes.add(key); else classes.delete(key); }, contains: key => classes.has(key) } });
    }
    for (const id of ['enabled', 'router_enabled']) nodes.set('#rpg_tracker_' + id, {});
    const header = { style: {} };
    nodes.get('#rpg-tracker-panel').querySelector = () => header;
    return { nodes, header, querySelector: selector => nodes.get(selector) || null };
}
const active = { enabled: true, paused: false, routerEnabled: true };
beforeEach(() => {
    readStateComponent.mockReset().mockReturnValue({ scopeId: 'current', value: { ...active } });
    setTrackerBusy(false, { querySelector: () => null });
});

describe('committed runtime status', () => {
    it('reads only its owning global fields and rejects another authority', () => {
        expect(readRuntimeStatus()).toEqual(active);
        expect(readStateComponent).toHaveBeenLastCalledWith('global-config', { fields: ['enabled', 'paused', 'routerEnabled'] });
        expect(() => readRuntimeStatus(() => ({ scopeId: 'a', value: active }))).toThrow('not loaded');
    });
    it('keeps master power distinct from Lore preference and preserves unrelated classes', () => {
        const root = fixture(), state = Object.freeze({ enabled: false, paused: true, routerEnabled: true });
        renderRuntimeStatus(root, { state });
        expect(root.nodes.get('#rpg-tracker-panel').classList.contains('is-disabled')).toBe(true);
        expect(root.nodes.get('#rpg-tracker-panel').classList.contains('is-paused')).toBe(false);
        expect(root.nodes.get('#rpg-tracker-status').classList.contains('active')).toBe(false);
        expect(root.nodes.get('#rpg-tracker-status').classList.contains('unrelated')).toBe(true);
        expect(root.nodes.get('#rpg-tracker-agent').classList.contains('is-agent-disabled')).toBe(true);
        expect(root.nodes.get('#rpg_tracker_router_enabled').checked).toBe(true);
        expect(root.nodes.get('#rpg_tracker_enabled').checked).toBe(false);
        expect(root.nodes.get('#rpg-tracker-pause-banner').textContent).toBe('');
        expect(root.header.style.pointerEvents).toBe('auto');
    });
    it('renders acknowledged pause/resume independently of transient server busy state', () => {
        const root = fixture();
        setTrackerBusy(true, root);
        expect(isTrackerBusy()).toBe(true);
        renderRuntimeStatus(root, { state: { ...active, paused: true } });
        expect(root.nodes.get('#rpg-tracker-status').classList.contains('running')).toBe(true);
        expect(root.nodes.get('#rpg-tracker-stop-btn').style.display).toBe('flex');
        expect(root.nodes.get('#rpg-tracker-pause-banner').textContent).toBe('TRACKER UPDATES PAUSED');
        expect(root.nodes.get('#rpg-tracker-pause-btn').title).toBe('Resume Tracker');
        setTrackerBusy(false, root);
        expect(root.nodes.get('#rpg-tracker-status').classList.contains('running')).toBe(false);
        expect(root.nodes.get('#rpg-tracker-pause-btn').title).toBe('Pause Tracker');
        expect(root.nodes.get('#rpg-tracker-stop-btn').style.display).toBe('none');
    });
    it('paints whichever controls exist without requiring a tracker panel or pause button', () => {
        const checkbox = {}, agent = { classList: { toggle: vi.fn() } };
        renderRuntimeStatus({ querySelector: selector => ({ '#rpg_tracker_enabled': checkbox, '#rpg-tracker-agent': agent })[selector] }, { state: active });
        expect(checkbox.checked).toBe(true);
        expect(agent.classList.toggle).toHaveBeenCalledWith('is-agent-disabled', false);
    });
});
