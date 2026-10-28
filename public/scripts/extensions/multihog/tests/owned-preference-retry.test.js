import { expect, it, vi } from 'vitest';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';

function fixture() {
    let revision = 0, nonce = 0, lose = true; const receipts = new Map(), value = { flag: false, other: false }, fence = new AbortController();
    const read = () => ({ component: 'global-config', scopeId: 'current', revision, value: { ...value } });
    const write = vi.fn(async (changes, options) => {
        if (!receipts.has(options.mutationId)) {
            expect(options.expectedRevision).toBe(revision); Object.assign(value, changes); revision++;
            receipts.set(options.mutationId, structuredClone(read()));
        }
        if (lose) { lose = false; throw new Error('lost acknowledgement'); }
        return structuredClone(receipts.get(options.mutationId));
    });
    const editor = createOwnedPreferenceEditor('global-config', { label: 'Retry', fields: { 'global-config': ['flag', 'other'] },
        valid: (_key, value) => typeof value === 'boolean' }, { read, global: write, identity: () => ({ chatId: 'A', state: 'loaded' }),
        signal: () => fence.signal, mutationId: () => `intent-${++nonce}`, register: () => () => {} });
    return { editor, write, receipts, fence, read, value };
}

it('retrying the same acknowledged-but-unseen intent sends only the original envelope and no second revision', async () => {
    const f = fixture(); await expect(f.editor.save({ flag: true })).rejects.toThrow('lost acknowledgement');
    await f.editor.save({ flag: true });
    expect(f.write).toHaveBeenCalledTimes(2); expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
    expect(f.receipts.size).toBe(1); expect(f.read().revision).toBe(1); expect(f.editor.hasPending('flag')).toBe(false);
});

it('a different queued edit follows the original receipt and keeps its distinct owning values', async () => {
    const f = fixture(); await expect(f.editor.save({ flag: true })).rejects.toThrow('lost acknowledgement');
    await f.editor.save({ other: true });
    expect(f.write).toHaveBeenCalledTimes(3); expect(f.write.mock.calls[0]).toEqual(f.write.mock.calls[1]);
    expect(f.write.mock.calls[2]).toEqual([{ other: true }, { expectedRevision: 1, mutationId: 'intent-2' }]);
    expect(f.read().revision).toBe(2); expect(f.value).toEqual({ flag: true, other: true });
});

it('an aborted view cannot resend even the same pending intent', async () => {
    const f = fixture(); await expect(f.editor.save({ flag: true })).rejects.toThrow('lost acknowledgement'); f.fence.abort();
    await expect(f.editor.save({ flag: true })).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
    expect(f.write).toHaveBeenCalledOnce(); expect(f.receipts.size).toBe(1);
});
