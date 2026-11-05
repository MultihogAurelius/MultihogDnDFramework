import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createPanelContentMode } from '../../../multihog/panel-content-mode.js';

it('resets rebuilt panels to Tracker without reading a saved tab or any campaign', () => {
    const owner = createPanelContentMode();
    expect(owner.read()).toBe('tracker');
    owner.set('agent'); expect(owner.read()).toBe('agent');
    expect(owner.reset()).toBe('tracker');
    expect(readFileSync(new URL('../../../multihog/panel-content-mode.js', import.meta.url), 'utf8')).not.toMatch(/Storage|setItem/);
});
it('rejects invalid views before changing state', () => {
    const owner = createPanelContentMode();
    owner.set('agent'); expect(owner.read()).toBe('agent');
    expect(() => owner.set('other')).toThrow('Unknown'); expect(owner.read()).toBe('agent');
    owner.reset(); expect(owner.read()).toBe('tracker');
});
it('all panel consumers use the same imported view owner, with no settings mirror', () => {
    for (const path of ['../../../multihog/agent-view-refresh.js', '../adventure-companion.js', '../src/ui/panel/panel-builder.js']) {
        const source = readFileSync(new URL(path, import.meta.url), 'utf8');
        expect(source).toContain('getPanelContentMode()');
        expect(source).not.toContain('trackerContentMode');
        expect(source).not.toMatch(/localStorage\.(?:getItem|setItem)\('rpg_tracker_content_mode'/);
    }
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(source).not.toContain('function syncOnboardingUI()');
    const cards = readFileSync(new URL('../src/ui/panel/card-events.js', import.meta.url), 'utf8');
    expect(cards).toContain('bindNarratorOptions(el');
});
