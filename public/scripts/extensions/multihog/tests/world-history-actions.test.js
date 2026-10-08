import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: vi.fn(), getChatViewSignal: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ inspectCampaignWorldHistory: vi.fn(), purgeCampaignWorldHistory: vi.fn() }));
import { captureWorldHistoryPurge } from '../../../multihog/world-history-actions.js';

function fixture() {
    let chatId = 'A', controller = new AbortController();
    const snapshot = { chatId: 'A', token: 'inspected', entryIds: ['WORLD:1'] };
    const deps = { getIdentity: () => ({ chatId }), getViewSignal: () => controller.signal,
        inspect: vi.fn(async () => snapshot), commit: vi.fn(async () => ({ ok: true, chatId: 'A' })), mutationId: 'fixed-mutation' };
    return { deps, snapshot, task: captureWorldHistoryPurge(deps), navigate(id) {
        controller.abort(); controller = new AbortController(); chatId = id;
    } };
}

describe('confirmed World History action ownership', () => {
    it('inspects before commit, owns detached targets and reuses the mutation ID on retry', async () => {
        const f = fixture();
        await expect(f.task.purge()).rejects.toThrow('Inspect');
        const shown = await f.task.inspect();
        expect(f.deps.inspect).toHaveBeenCalledWith({ chatId: 'A', includeSkeleton: true });
        shown.entryIds.push('NPC:99'); f.snapshot.entryIds.push('NPC:100');
        expect(await f.task.purge()).toEqual({ ok: true, chatId: 'A' });
        expect(f.deps.commit).toHaveBeenCalledWith({ chatId: 'A', token: 'inspected', entryIds: ['WORLD:1'] },
            { mutationId: 'fixed-mutation' });
        await f.task.purge();
        expect(f.deps.commit.mock.calls[1]).toEqual(f.deps.commit.mock.calls[0]);
    });

    it('waits for the server acknowledgement and propagates rejection without success', async () => {
        const f = fixture(); await f.task.inspect();
        let reject; f.deps.commit.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
        let completed = false;
        const pending = f.task.purge().then(result => { completed = true; return result; });
        expect(completed).toBe(false);
        reject(new Error('Revision conflict'));
        await expect(pending).rejects.toThrow('Revision conflict');
        expect(completed).toBe(false);
    });

    it('navigation during confirmation cannot retarget the inspected purge', async () => {
        const f = fixture(); await f.task.inspect(); f.navigate('B');
        expect(await f.task.purge()).toEqual({ ok: false, detached: true });
        expect(f.deps.commit).not.toHaveBeenCalled();
    });

    it('a revisited original chat does not revive the confirmation', async () => {
        const f = fixture(); await f.task.inspect(); f.navigate('B'); f.navigate('A');
        expect(await f.task.purge()).toEqual({ ok: false, detached: true });
        expect(f.deps.commit).not.toHaveBeenCalled();
    });

    it.each(['inspect', 'commit'])('detaches late %s outcomes after navigation', async stage => {
        const f = fixture();
        if (stage === 'commit') await f.task.inspect();
        let finish; f.deps[stage].mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const pending = stage === 'inspect' ? f.task.inspect() : f.task.purge();
        f.navigate('B'); finish(stage === 'inspect' ? f.snapshot : { ok: true, chatId: 'A' });
        expect(await pending).toEqual({ ok: false, detached: true });
    });

    it('does not retain the old name-derived whole-book and split-state purge path', () => {
        const router = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(router).not.toContain('clearWorldInfoBookEntries');
        expect(router).not.toContain('purgeWorldHistoryForChat');
        const handler = index.slice(index.indexOf('async function confirmAndPurgeWorldHistory()'), index.indexOf('function sleepMs'));
        expect(handler.indexOf('await task.inspect()')).toBeLessThan(handler.indexOf('Popup.show.confirm'));
        expect(handler.indexOf('await task.purge()')).toBeLessThan(handler.indexOf('toastr.success'));
        expect(handler).not.toContain('getEffectiveRouterCampaignPrefix');
        expect(handler).not.toContain('saveSettings');
    });
});
