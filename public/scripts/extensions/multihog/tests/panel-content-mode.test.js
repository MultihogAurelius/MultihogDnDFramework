import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createPanelContentMode } from '../../../multihog/panel-content-mode.js';

it('resets rebuilt panels to Tracker without reading a saved tab or any campaign', () => {
    const storage = { getItem: vi.fn(() => 'agent'), setItem: vi.fn(), removeItem: vi.fn() };
    const owner = createPanelContentMode({ storage: () => storage });
    expect(owner.read()).toBe('tracker');
    owner.set('agent'); expect(owner.read()).toBe('agent');
    expect(owner.reset()).toBe('tracker');
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(storage.setItem).toHaveBeenCalledExactlyOnceWith('rpg_tracker_content_mode', 'agent');
    expect(storage.removeItem).toHaveBeenCalledExactlyOnceWith('rpg_tracker_agent_visible');
});
it('keeps detached Agent visibility separate from transient main-pane painting', () => {
    const storage = { setItem: vi.fn(), removeItem: vi.fn() };
    const owner = createPanelContentMode({ storage: () => storage });
    owner.set('agent');
    owner.set('tracker', { persist: false }); expect(owner.read()).toBe('tracker');
    owner.set('agent', { persist: false }); expect(owner.read()).toBe('agent');
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    owner.set('tracker'); expect(owner.read()).toBe('tracker');
    expect(storage.setItem).toHaveBeenLastCalledWith('rpg_tracker_content_mode', 'tracker');
});
it('rejects invalid views before changing state and works when UI storage is denied', () => {
    const owner = createPanelContentMode({ storage: () => { throw new Error('Storage unavailable'); } });
    owner.set('agent'); expect(owner.read()).toBe('agent');
    expect(() => owner.set('other')).toThrow('Unknown'); expect(owner.read()).toBe('agent');
    owner.reset(); expect(owner.read()).toBe('tracker');
});
it('all panel consumers use the same imported view owner, with no settings mirror', () => {
    for (const path of ['../index.js', '../adventure-companion.js', '../src/ui/panel/panel-builder.js']) {
        const source = readFileSync(new URL(path, import.meta.url), 'utf8');
        expect(source).toContain('getPanelContentMode()');
        expect(source).not.toContain('trackerContentMode');
        expect(source).not.toMatch(/localStorage\.(?:getItem|setItem)\('rpg_tracker_content_mode'/);
    }
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const onboarding = source.slice(source.indexOf('function syncOnboardingUI()'), source.indexOf('// ── Renderer / navigation state'));
    expect(onboarding).toContain('bindNarratorOptions(onboarding)');
    expect(onboarding).not.toMatch(/getSettings|\.checked\s*=|syspromptModules/);
});
