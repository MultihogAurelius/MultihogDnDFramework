import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../ui-geometry.js', () => ({ canResizePanels: () => false, makeDraggable: vi.fn() }));
import { createDetachedPanel } from '../src/ui/panel/detached-panel.js';
import { loadDetached, saveDetached } from '../../../multihog/detached-panel-state.js';

let nodes, read, refresh, button;
beforeEach(() => {
    nodes = new Map(); button = new EventTarget(); localStorage.clear();
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('document', {
        getElementById: id => nodes.get(id) || null,
        createElement: () => ({ id: '', style: {}, innerHTML: '', querySelector: selector => selector === '.rt-reattach-btn' ? button : null,
            remove() { nodes.delete(this.id); } }),
        body: { appendChild: node => nodes.set(node.id, node) },
    });
    read = vi.fn(() => ({ revision: 5, value: { trackerTheme: 'rt-theme-custom', trackerModuleDatabase: [
        { id: 'module-uuid', tag: 'FUEL', label: '<img src=x onerror=bad()>', icon: '<script>bad()</script>' },
    ] } }));
    refresh = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());
it('reads only canonical global metadata and renders escaped labels through an injected callback', () => {
    createDetachedPanel('FUEL', { read, refresh });
    expect(read).toHaveBeenCalledWith('global-config', { fields: ['trackerModuleDatabase', 'trackerTheme'] });
    const panel = nodes.get('rt-detached-panel-FUEL');
    expect(panel.className).toContain('rt-theme-custom');
    expect(panel.innerHTML).toContain('&lt;img'); expect(panel.innerHTML).toContain('&lt;script&gt;');
    expect(panel.innerHTML).not.toContain('<img'); expect(panel.innerHTML).not.toContain('<script>');
    expect(refresh).toHaveBeenCalledTimes(1);
});
it('does not create a duplicate panel or reread state for an existing panel', () => {
    createDetachedPanel('FUEL', { read, refresh }); createDetachedPanel('FUEL', { read, refresh });
    expect(nodes.size).toBe(1); expect(read).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(1);
});
it('reattaches only the requested panel and keeps unrelated UI layout selections', () => {
    saveDetached(new Set(['FUEL', 'QUESTS'])); createDetachedPanel('FUEL', { read, refresh });
    button.dispatchEvent(new Event('click'));
    expect(nodes.size).toBe(0); expect([...loadDetached()]).toEqual(['QUESTS']); expect(refresh).toHaveBeenCalledTimes(2);
});
it('does not create partial UI or change layout state after a failed authoritative read', () => {
    saveDetached(new Set(['QUESTS'])); read.mockImplementation(() => { throw new Error('State unavailable'); });
    expect(() => createDetachedPanel('FUEL', { read, refresh })).toThrow('State unavailable');
    expect(nodes.size).toBe(0); expect(refresh).not.toHaveBeenCalled(); expect([...loadDetached()]).toEqual(['QUESTS']);
});
it('removes the new panel if initial rendering fails', () => {
    refresh.mockImplementation(() => { throw new Error('Render failed'); });
    expect(() => createDetachedPanel('FUEL', { read, refresh })).toThrow('Render failed'); expect(nodes.size).toBe(0);
});
it('requires an explicit renderer and bounded tag before reading or changing UI', () => {
    expect(() => createDetachedPanel('FUEL')).toThrow('render callback');
    for (const tag of ['', null, 'x'.repeat(129), 'FUEL\nBAD']) expect(() => createDetachedPanel(tag, { read, refresh })).toThrow('panel tag');
    expect(nodes.size).toBe(0); expect(read).not.toHaveBeenCalled();
});
it('keeps the canonical panel controller free of settings and runtime action bridges', () => {
    const source = readFileSync(new URL('../src/ui/panel/detached-panel.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/getSettings|runtime-bridge|getRuntimeActions/);
    const layout = readFileSync(new URL('../../../multihog/detached-panel-state.js', import.meta.url), 'utf8');
    expect(layout).not.toMatch(/getRuntimeSettings|currentMemo|indexedDB|campaign-config/);
});
