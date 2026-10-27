import { expect, it, vi } from 'vitest';
import { createTrackerModulePanel } from '../../../multihog/tracker-module-panel.js';
import { readFileSync } from 'node:fs';
function fixture() {
    const fence = new AbortController(), context = { chat: { chatId: 'original', revision: 8 }, globalView: { revision: 2 }, campaignView: { revision: 3 } };
    const read = vi.fn(() => ({ scopeId: 'original', revision: 4 })), assert = vi.fn();
    const view = { chatId: 'original', chatRevision: 8, revisions: { 'global-config': 2, 'campaign-config': 3, scheduler: 4 },
        settings: { modules: { party: true }, customFields: [], gameSystems: [], displayGroups: [], blockOrder: ['PARTY'], fullOrder: ['PARTY'] } };
    const inspect = vi.fn(async () => structuredClone(view)), write = vi.fn(async () => ({ ok: true }));
    return { fence, context, view, read, inspect, write, assert, options: { signal: fence.signal, capture: () => context, assert, read,
        inspect, write, flush: vi.fn(async () => {}), mutationId: () => 'module-action' } };
}
it('inspects only the captured UUID/revisions and exposes an immutable metadata view', async () => {
    const f = fixture(), panel = await createTrackerModulePanel(f.options);
    expect(f.inspect).toHaveBeenCalledWith('original'); expect(Object.isFrozen(panel.settings.modules)).toBe(true);
    expect(() => { panel.settings.modules.party = false; }).toThrow();
    const operation = { type: 'enabled', tag: 'PARTY', enabled: false }; await panel.submit(operation);
    expect(f.write).toHaveBeenCalledWith(operation, { context: expect.objectContaining({ schedulerView: { scopeId: 'original', revision: 4 }, viewSignal: f.fence.signal }), mutationId: 'module-action' });
});
it('stale inspection or calendar changes prevent dispatch', async () => {
    const f = fixture(); f.view.revisions.scheduler = 5;
    await expect(createTrackerModulePanel(f.options)).rejects.toThrow('inspected module panel changed');
    const current = fixture(), panel = await createTrackerModulePanel(current.options); current.read.mockReturnValue({ scopeId: 'original', revision: 9 });
    await expect(panel.submit({ type: 'reset', tag: 'TIME' })).rejects.toThrow('calendar changed'); expect(current.write).not.toHaveBeenCalled();
});
it('uncertain module actions retry exactly and reject different pending intent', async () => {
    const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost module acknowledgement'));
    const panel = await createTrackerModulePanel(f.options), operation = { type: 'reset', tag: 'TIME' };
    await expect(panel.submit(operation)).rejects.toThrow('lost module');
    await expect(panel.submit({ type: 'reset', tag: 'XP' })).rejects.toThrow('original pending');
    await panel.submit(operation); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
});
it('navigation and overlap cannot redirect a submitted module action', async () => {
    const f = fixture(); let done; f.write.mockImplementation(() => new Promise(resolve => { done = resolve; }));
    const panel = await createTrackerModulePanel(f.options), operation = { type: 'reset', tag: 'TIME' }, pending = panel.submit(operation);
    await expect(panel.submit(operation)).rejects.toThrow('no longer writable'); f.fence.abort(); done({ ok: true });
    expect(await pending).toMatchObject({ detached: true });
});
it('module panel rendering has no mutable settings facade, tag sanitation or snapshot save helper', () => {
    const source = readFileSync(new URL('../ui-editors.js', import.meta.url), 'utf8');
    for (const retired of ['getSettings', 'saveSettingsFields', 'persistEditorFields', 'Sanitized tag:', 's.blockOrder =', 'settings.blockOrder =']) expect(source).not.toContain(retired);
    expect(source).toContain('createTrackerModulePanel()'); expect(source).toContain("type: 'move-group', groupId: group.id"); expect(source).toContain("kind: 'custom', id: field.id");
});
