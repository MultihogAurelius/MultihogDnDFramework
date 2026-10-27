import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createMapThemeEditor } from '../../../multihog/map-theme-editor.js';
import { createMapThemeQueue } from '../../../multihog/map-theme-queue.js';
import { prepareMapThemeIntent } from '../../../multihog/map-theme-contract.js';
import { DEFAULT_MAP_THEME } from '../src/state/map-themes.js';
afterEach(() => vi.useRealTimers());
function fixture() {
    const fence = new AbortController(), receipts = new Map();
    let revision = 2, remoteRevision = 2, remote = {}, values = {}, lost = false;
    const view = () => ({ mapTheme: { ...DEFAULT_MAP_THEME, ...values.mapTheme }, savedMapThemePresets: values.savedMapThemePresets || {}, activeMapThemePresetId: values.activeMapThemePresetId ?? 'factory:ember' });
    const capture = vi.fn(() => ({ chat: { chatId: 'original', revision: 4 }, globalView: { revision }, campaignView: { revision: 3 } }));
    const write = vi.fn(async (operation, options) => {
        if (!receipts.has(options.mutationId)) {
            const prepared = prepareMapThemeIntent(remote, operation);
            for (const op of prepared.operations) {
                const path = Array.isArray(op.path) ? op.path : [op.path]; let cursor = remote;
                for (const key of path.slice(0, -1)) cursor = cursor[key] ||= {};
                if (op.type === 'delete') delete cursor[path.at(-1)]; else cursor[path.at(-1)] = structuredClone(op.value);
            }
            if (prepared.operations.length) remoteRevision++;
            receipts.set(options.mutationId, { ok: true, chatId: 'original', type: operation.type, name: prepared.name, presetId: prepared.presetId,
                revisions: { 'global-config': remoteRevision, 'campaign-config': 3 } });
        }
        if (lost) { lost = false; throw new Error('lost acknowledgement'); }
        values = structuredClone(remote); revision = remoteRevision; return structuredClone(receipts.get(options.mutationId));
    });
    let sequence = 0;
    const options = { identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal, capture,
        assert: vi.fn(), read: view, write, mutationId: () => `theme-${++sequence}` };
    return { options, capture, write, fence, view, create: () => createMapThemeEditor(options), lose: () => { lost = true; } };
}
it('picker movement batches only changed fields, previews at90ms and persists at600ms', async () => {
    vi.useFakeTimers(); const f = fixture(), preview = vi.fn(), saved = vi.fn(), report = vi.fn();
    const queue = createMapThemeQueue({ create: f.create, register: () => () => {}, preview, saved, report });
    queue.stage({ accent: '#112233' }); queue.stage({ frame: '#445566' });
    await vi.advanceTimersByTimeAsync(89); expect(preview).not.toHaveBeenCalled(); expect(f.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(preview.mock.calls[0][0].mapTheme.accent).toBe('#112233');
    await vi.advanceTimersByTimeAsync(509); expect(f.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(f.write).toHaveBeenCalledOnce(); expect(saved).toHaveBeenCalledOnce(); expect(report).not.toHaveBeenCalled();
    expect(f.write.mock.calls[0][0]).toEqual({ type: 'patch', values: { accent: '#112233', frame: '#445566' } });
});
it('navigation drain writes the staged overlay without waiting for a timer or writing twice', async () => {
    vi.useFakeTimers(); const f = fixture(); let drain;
    const queue = createMapThemeQueue({ create: f.create, register: flush => { drain = flush; return vi.fn(); } });
    queue.stage({ backgroundImageStrength: 37 }); await drain();
    expect(f.view().mapTheme.backgroundImageStrength).toBe(37);
    await vi.advanceTimersByTimeAsync(1000); expect(f.write).toHaveBeenCalledOnce(); expect(queue.hasWork()).toBe(false);
});
it('uncertain picker writes replay the original envelope before applying newer staged colors', async () => {
    const f = fixture(), queue = createMapThemeQueue({ create: f.create, register: () => () => {} }); f.lose();
    await expect(queue.stage({ accent: '#112233' }, true)).rejects.toThrow('lost acknowledgement');
    expect(queue.hasWork()).toBe(true);
    await queue.stage({ frame: '#445566' }, true);
    expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]); expect(f.write).toHaveBeenCalledTimes(3);
    expect(f.view().mapTheme).toMatchObject({ accent: '#112233', frame: '#445566' });
});
it('preset dialogs retain inspected revisions and retries, but cannot change an uncertain intent', async () => {
    const f = fixture(), editor = f.create(), operation = { type: 'save', name: 'Night.1', overwrite: false }; f.lose();
    await expect(editor.commit(operation)).rejects.toThrow('lost acknowledgement');
    await expect(editor.commit({ ...operation, name: 'Other' })).rejects.toThrow('pending map theme');
    await editor.commit(operation); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    expect(editor.read().savedMapThemePresets['Night.1']).toEqual(DEFAULT_MAP_THEME);
    expect(editor.read().activeMapThemePresetId).toBe('user:Night.1');
});
it('navigation, stale revisions and substituted acknowledgements cannot publish or redirect a theme action', async () => {
    const f = fixture(), editor = f.create(); f.fence.abort();
    await expect(editor.commit({ type: 'load', presetId: 'factory:ember' })).rejects.toThrow('current'); expect(f.write).not.toHaveBeenCalled();
    const g = fixture(), other = g.create(); g.options.assert.mockImplementation(() => { throw new Error('revision changed'); });
    await expect(other.commit({ type: 'load', presetId: 'factory:ember' })).rejects.toThrow('revision changed'); expect(g.write).not.toHaveBeenCalled();
    const h = fixture(), forged = h.create(); h.write.mockResolvedValue({ ok: true, chatId: 'foreign' });
    await expect(forged.commit({ type: 'load', presetId: 'factory:ember' })).rejects.toThrow('Invalid map theme acknowledgement');
});
it('a background result arriving after navigation cannot replace the newly visible theme', async () => {
    const f = fixture(), editor = f.create(); let finish;
    f.write.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const saving = editor.commit({ type: 'patch', values: { backgroundImage: 'data:image/png;base64,AQID' } });
    f.fence.abort(); finish({ ok: true }); expect(await saving).toMatchObject({ detached: true });
    expect(editor.read().mapTheme.backgroundImage).toBe('');
});
it('theme controls are imported owners, with no settings facade or snapshot writer in their UI', () => {
    const source = readFileSync(new URL('../../../multihog/map-theme-controls.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/getSettings\(|saveSettingsFields|commitUiFields|queueUiFields/);
    expect(source).toContain('const editor = await queue.review(), operation = await build(editor.read())');
    expect(source).toContain('await editor.commit(operation)');
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(index).not.toContain('scheduleMapThemeSave'); expect(index).not.toContain('markMapThemeCustom');
});
