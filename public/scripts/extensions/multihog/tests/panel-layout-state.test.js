import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { PANEL_LAYOUT_FIELDS, readPanelLayout } from '../../../multihog/panel-layout-state.js';
import { stateAuthorityForKey } from '../../../multihog/schema-registry.js';
import { buildPanelMarkup } from '../src/ui/panel/panel-markup.js';

it('declares every markup field once under its registered authority', () => {
    const markup = readFileSync(new URL('../src/ui/panel/panel-markup.js', import.meta.url), 'utf8');
    const fields = Object.values(PANEL_LAYOUT_FIELDS).flat();
    expect(new Set(fields).size).toBe(fields.length);
    for (const key of new Set([...markup.matchAll(/settings\.([A-Za-z\d_]+)/g)].map(match => match[1]))) expect(fields).toContain(key);
    for (const [component, keys] of Object.entries(PANEL_LAYOUT_FIELDS)) for (const key of keys) expect(stateAuthorityForKey(key)).toBe(component);
});
it('renders an intentional zero direct lookback instead of the factory fallback', () => {
    const html = buildPanelMarkup({ settings: { currentMemo: '', directPromptContext: 0 }, ui: {} });
    expect(html).toMatch(/id="rt-prompt-context-val"[^>]*value="0"/);
});
it.each(['unloaded', 'failed'])('never reads campaign components during %s startup', state => {
    const read = vi.fn(() => ({ scopeId: 'current', value: { enabled: true } }));
    const view = readPanelLayout({ identity: () => ({ state, chatId: 'stale-chat' }), read });
    expect(view).toEqual({ enabled: true, currentMemo: '', lastDelta: '' });
    expect(Object.isFrozen(view)).toBe(true);
    expect(read.mock.calls.map(([component]) => component)).toEqual(['global-config']);
});
it('reads only the captured loaded campaign and rejects a mismatched authority', () => {
    const target = { state: 'loaded', chatId: 'a' };
    const read = vi.fn((component, options) => {
        target.chatId = 'b';
        return { scopeId: component === 'global-config' ? 'current' : options.chatId, value: {} };
    });
    readPanelLayout({ identity: () => target, read });
    expect(read.mock.calls.slice(1).every(([, options]) => options.chatId === 'a')).toBe(true);
    expect(() => readPanelLayout({ identity: () => target, read: () => ({ scopeId: 'foreign', value: {} }) })).toThrow('authority');
});
