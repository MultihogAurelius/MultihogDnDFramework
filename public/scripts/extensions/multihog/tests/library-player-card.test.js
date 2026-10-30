import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { captureLibraryPlayerCard } from '../../../multihog/library-player-card.js';

function fixture() {
    const target = { state: 'loaded', chatId: 'a', revision: 7, loadToken: 'token' }, fence = new AbortController(), drains = new Set();
    const record = { id: 'library-id', name: 'Sera', content: 'Merchant' };
    let card = { name: 'Old PC' };
    const read = vi.fn(component => component === 'global-config' ? { scopeId: 'current', revision: 3, value: { npcLibrary: [record] } }
        : { scopeId: 'a', revision: 4, value: { playerCharacter: card } });
    const write = vi.fn(async input => {
        card = { name: record.name, bio: record.content };
        return { scopeId: 'a', component: 'tracker', revision: 5, mutationId: input.mutationId,
            libraryId: record.id, globalRevision: 3, record, value: { playerCharacter: card } };
    });
    const options = { identity: () => target, signal: () => fence.signal, read, write, flush: vi.fn(), mutationId: () => 'install',
        register: drain => { drains.add(drain); return () => drains.delete(drain); } };
    return { target, fence, drains, read, write, options, capture: () => captureLibraryPlayerCard(record.id, 3, options), replaceCard: value => { card = value; } };
}
it('captures the displayed ID and revisions and joins installation retries/drains without resaving an acknowledged card', async () => {
    const f = fixture(), action = await f.capture(); f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(action.install()).rejects.toThrow('lost acknowledgement'); expect(action.installed).toBe(false); expect(f.drains.size).toBe(1);
    await [...f.drains][0](); expect(action.installed).toBe(true); expect(f.drains.size).toBe(0);
    expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
    expect(f.write.mock.calls[0][0]).toEqual({ chatId: 'a', expectedChatRevision: 7, expectedTrackerRevision: 4,
        expectedGlobalRevision: 3, libraryId: 'library-id', loadToken: 'token', mutationId: 'install' });
    await action.install(); expect(f.write).toHaveBeenCalledTimes(2);
});
it('rejects a stale displayed library before approval', async () => {
    const f = fixture(); await expect(captureLibraryPlayerCard('library-id', 2, f.options)).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(f.write).not.toHaveBeenCalled();
});
it('cannot install or dispatch follow-up after navigation during confirmation', async () => {
    const f = fixture(), action = await f.capture(); f.target.chatId = 'b';
    expect(() => action.assertCurrent()).toThrow(); expect(() => action.install()).toThrow(); expect(f.write).not.toHaveBeenCalled();
});
it('never publishes a late acknowledgement into a different campaign', async () => {
    const f = fixture(), action = await f.capture(); let finish;
    f.write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ revision: 5 }); }));
    const pending = action.install(); f.target.chatId = 'b'; finish(); await expect(pending).rejects.toThrow();
    expect(f.write.mock.calls[0][0].chatId).toBe('a'); expect(action.installed).toBe(true); expect(f.drains.size).toBe(0);
});
it('blocks portrait or Tracker follow-up if the installed card is replaced in the same chat', async () => {
    const f = fixture(), action = await f.capture(); await action.install();
    f.replaceCard({ name: 'A different PC', bio: 'Different identity' });
    expect(() => action.assertCurrent()).toThrow(); expect(() => action.install()).toThrow();
    expect(f.write).toHaveBeenCalledOnce();
});
it('removes the entrypoint/panel mutable-settings handoff and browser-built Player Card instruction', () => {
    const panel = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
    const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(panel).not.toMatch(/\bgetSettings\b|\bsaveSettingsFields\b|buildApplyLibraryCardAsPcPrompt/);
    expect(entry).not.toMatch(/\bgetSettings\b/);
    expect(panel).toContain("selector: { kind: 'player' }"); expect(panel).toContain("mode: 'library-player'");
    expect(panel).toContain("Popup.show.confirm('Remove library card'");
    expect(panel).not.toContain('confirm(`Remove "${rec.name}"');
});
