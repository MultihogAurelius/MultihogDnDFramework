import { expect, it, vi } from 'vitest';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
function fixture(failSecond = false) {
    let revision = 0, queued = false, followup; const value = {}, drains = new Set();
    const write = vi.fn(async changes => {
        if (failSecond && Object.hasOwn(changes, 'b')) throw new Error('second-round acknowledgement lost');
        Object.assign(value, changes); revision++;
        return { component: 'global-config', scopeId: 'current', revision, value: { ...value } };
    });
    const editor = createOwnedPreferenceEditor('global-config', { label: 'Drain', fields: { 'global-config': ['a', 'b'] }, valid: (_key, v) => typeof v === 'string' }, {
        identity: () => ({ state: 'loaded', chatId: 'chat' }), signal: () => new AbortController().signal,
        read: () => ({ component: 'global-config', scopeId: 'current', revision, value: { ...value } }), global: write,
        register: drain => { drains.add(drain); return () => drains.delete(drain); },
        onSaved() { if (!queued) { queued = true; editor.stage({ b: 'second' }, 0); followup = editor.flush(); followup.catch(() => {}); } },
    });
    return { editor, write, drains, value, get followup() { return followup; } };
}
it('a drain requested during acknowledgement publication also waits for the newly staged edit', async () => {
    const f = fixture(); await f.editor.save({ a: 'first' }); await f.followup;
    expect(f.write.mock.calls.map(call => call[0])).toEqual([{ a: 'first' }, { b: 'second' }]);
    expect(f.value).toEqual({ a: 'first', b: 'second' }); expect(f.drains.size).toBe(0); expect(f.editor.hasPending('b')).toBe(false);
});
it('the follow-up drain reports failure and retains the second edit for explicit retry', async () => {
    const f = fixture(true); await f.editor.save({ a: 'first' });
    await expect(f.followup).rejects.toThrow('second-round acknowledgement lost');
    expect(f.editor.hasPending('b')).toBe(true); expect(f.drains.size).toBe(1);
});
