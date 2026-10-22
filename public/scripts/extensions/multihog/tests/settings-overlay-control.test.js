import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const store = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: store.read, commitGlobalValues: store.commit }));
import { getSettingsOverlayAppearance, setSettingsOverlayAppearance } from '../src/ui/settings-overlay.js';

let overlay, current, classes, button;
beforeEach(() => {
    vi.clearAllMocks(); classes = new Set(['rt-so-mode-light']);
    button = { disabled: false, dataset: { mode: 'dark' }, classList: { toggle: vi.fn() } };
    overlay = { querySelectorAll: () => [button], classList: { remove: (...names) => names.forEach(name => classes.delete(name)), add: name => classes.add(name) } };
    current = overlay; vi.stubGlobal('document', { getElementById: () => current });
    store.read.mockReturnValue({ revision: 8, value: { settingsOverlayAppearance: 'light' } });
    store.commit.mockResolvedValue({ revision: 9, value: { settingsOverlayAppearance: 'dark' } });
});
afterEach(() => vi.unstubAllGlobals());
it('reads only the owning global appearance field', () => {
    expect(getSettingsOverlayAppearance()).toBe('light');
    expect(store.read).toHaveBeenCalledWith('global-config', { fields: ['settingsOverlayAppearance'] });
});
it('does not change chrome before acknowledgement and prevents overlapping writes', async () => {
    let release; store.commit.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const saving = setSettingsOverlayAppearance('dark');
    expect(button.disabled).toBe(true); expect(classes.has('rt-so-mode-light')).toBe(true);
    await expect(setSettingsOverlayAppearance('light')).rejects.toThrow('already saving');
    expect(store.commit).toHaveBeenCalledTimes(1);
    expect(store.commit).toHaveBeenCalledWith({ settingsOverlayAppearance: 'dark' }, { expectedRevision: 8 });
    release({ revision: 9 }); await saving;
    expect(classes.has('rt-so-mode-dark')).toBe(true); expect(button.disabled).toBe(false);
});
it('keeps appearance unchanged and restores button state on a failed save', async () => {
    store.commit.mockRejectedValueOnce(new Error('Conflict'));
    await expect(setSettingsOverlayAppearance('dark')).rejects.toThrow('Conflict');
    expect(classes.has('rt-so-mode-light')).toBe(true); expect(button.disabled).toBe(false);
});
it('does not publish a late result into a rebuilt settings window', async () => {
    let release; store.commit.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const saving = setSettingsOverlayAppearance('dark'); current = { ...overlay };
    release({ revision: 9 }); await saving;
    expect(classes.has('rt-so-mode-dark')).toBe(false);
});
it('rejects unknown modes without writing or inventing a default choice', async () => {
    await expect(setSettingsOverlayAppearance('invalid')).rejects.toThrow('Choose Light or Dark');
    expect(store.commit).not.toHaveBeenCalled();
});
it('contains no flat settings access, optimistic settings mutation or swallowed write errors', () => {
    const source = readFileSync(new URL('../src/ui/settings-overlay.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/getSettings\(|saveGlobalFields|catch\(\(\)\s*=>\s*\{\}/);
});
