import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createMapRevealEditor, readMapRevealValue } from '../../../multihog/map-reveal-control.js';

function fixture() {
    let target = { state: 'loaded', chatId: 'chat-a' };
    const fence = new AbortController();
    const read = vi.fn(() => ({ component: 'map', scopeId: 'chat-a', revision: 7, value: { dungeonMapRevealAll: false } }));
    const commit = vi.fn(async (value, options) => ({ component: 'map', scopeId: options.chatId,
        revision: options.expectedRevision + 1, value }));
    const options = { read, commit, identity: () => target, signal: () => fence.signal, mutationId: vi.fn(() => 'reveal-id') };
    return { options, read, commit, editor: createMapRevealEditor(options), navigate() { target = { state: 'loaded', chatId: 'chat-b' }; }, fence };
}
describe('captured Reveal All preference', () => {
    it('reads and writes only its map field using the captured revision and immutable ID', async () => {
        const f = fixture(); expect(f.editor.value).toBe(false);
        expect(f.read).toHaveBeenCalledWith('map', { chatId: 'chat-a', fields: ['dungeonMapRevealAll'] });
        expect(await f.editor.set(true)).toMatchObject({ ok: true });
        expect(f.commit).toHaveBeenCalledWith({ dungeonMapRevealAll: true }, { chatId: 'chat-a', component: 'map', expectedRevision: 7, mutationId: 'reveal-id' });
        expect(f.editor.value).toBe(true); await f.editor.set(false);
        expect(f.commit.mock.calls[1][1].expectedRevision).toBe(8);
    });
    it('does not publish optimistically, singleflights overlap and retains the exact retry envelope', async () => {
        const f = fixture(); let reject;
        f.commit.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
        const first = f.editor.set(true), overlap = f.editor.set(true);
        expect(f.editor.value).toBe(false); expect(f.commit).toHaveBeenCalledTimes(1);
        reject(new Error('Lost acknowledgement'));
        await expect(first).rejects.toThrow('Lost acknowledgement'); await expect(overlap).rejects.toThrow('Lost acknowledgement');
        await expect(f.editor.set(false)).rejects.toThrow('pending Reveal All');
        await f.editor.set(true);
        expect(f.commit.mock.calls[0]).toEqual(f.commit.mock.calls[1]); expect(f.options.mutationId).toHaveBeenCalledTimes(1);
    });
    it('does not dispatch or adopt through navigation or a same-chat reload fence', async () => {
        const f = fixture(); f.navigate(); await expect(f.editor.set(true)).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
        expect(f.commit).not.toHaveBeenCalled();
        const g = fixture(); let finish;
        g.commit.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ component: 'map', scopeId: 'chat-a', revision: 8, value: { dungeonMapRevealAll: true } }); }));
        const pending = g.editor.set(true); g.fence.abort(); finish();
        expect(await pending).toMatchObject({ detached: true }); expect(g.editor.value).toBe(false);
    });
    it('rejects malformed acknowledgements and values; unchanged preferences do not write', async () => {
        const f = fixture(); await f.editor.set(false); expect(f.commit).not.toHaveBeenCalled();
        await expect(f.editor.set('true')).rejects.toThrow('boolean');
        f.commit.mockResolvedValueOnce({ component: 'map', scopeId: 'foreign', revision: 8, value: { dungeonMapRevealAll: true } });
        await expect(f.editor.set(true)).rejects.toThrow('Invalid Reveal All acknowledgement'); expect(f.editor.value).toBe(false);
        expect(readMapRevealValue({ identity: () => ({ state: 'unloaded' }), read: f.read })).toBe(false);
    });
    it('gates map repaint on acknowledgement and restores the checkbox on failure', () => {
        const source = readFileSync(new URL('../src/ui/panel/dungeon-map-panel.js', import.meta.url), 'utf8');
        const start = source.indexOf('const revealEditor = createMapRevealEditor()');
        const handler = source.slice(start, source.indexOf('for (const button of popupDom.querySelectorAll', start));
        expect(handler.indexOf('await revealEditor.set(enabled)')).toBeLessThan(handler.indexOf('revealAll = revealEditor.value'));
        expect(handler).toContain('control.checked = revealAll'); expect(handler).toContain('revealEditor.isCurrent()');
        expect(handler).not.toContain('getSettings');
        expect(source.indexOf('if (!mapEditor.isCurrent()) return;')).toBeLessThan(start);
    });
});
