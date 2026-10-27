import { expect, it, vi } from 'vitest';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
import { RNG_FIELDS, RNG_DEFAULTS, rngConfigurationChange } from '../../../multihog/rng-configuration-contract.js';

function fixture() {
    let revision = 0, value = { ...RNG_DEFAULTS }, nonce = 0;
    const drains = new Set(), fence = new AbortController();
    const write = vi.fn(async changes => { revision++; value = { ...changes }; return { component: 'campaign-config', scopeId: 'a', revision, value }; });
    const editor = createOwnedPreferenceEditor('campaign-config', { label: 'RNG', fields: { 'campaign-config': RNG_FIELDS }, valid: (_key, val) => typeof val === 'boolean' }, {
        identity: () => ({ state: 'loaded', chatId: 'a' }), signal: () => fence.signal,
        read: (_component, { fields }) => ({ component: 'campaign-config', scopeId: 'a', revision,
            value: Object.fromEntries(fields.map(key => [key, value[key]])) }), campaign: write,
        mutationId: () => `rng-${++nonce}`, register: drain => { drains.add(drain); return () => drains.delete(drain); },
    });
    return { editor, write, drains, fence };
}
it('registers a derived intent before its first asynchronous yield, so the navigation/generation drain waits', async () => {
    const f = fixture(), apply = f.write.getMockImplementation(); let finish;
    f.write.mockImplementationOnce((...args) => new Promise(resolve => { finish = () => resolve(apply(...args)); }));
    const task = f.editor.transform(RNG_FIELDS, value => rngConfigurationChange(value, { type: 'mode', value: 'hybrid' }));
    expect(f.drains.size).toBe(1);
    let done = false; const drain = [...f.drains][0]().then(() => { done = true; });
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce()); expect(done).toBe(false);
    finish(); await Promise.all([task, drain]); expect(f.drains.size).toBe(0);
});
it('retries a failed transform with its original nonce before deriving the next command from acknowledged values', async () => {
    const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(f.editor.transform(RNG_FIELDS, value => rngConfigurationChange(value, { type: 'mode', value: 'hybrid' }))).rejects.toThrow('lost');
    await f.editor.transform(RNG_FIELDS, value => rngConfigurationChange(value, { type: 'd100', enabled: true }));
    expect(f.write).toHaveBeenCalledTimes(3); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]);
    expect(f.write.mock.calls[2][0]).toMatchObject({ diceFunctionTool: true, diceD100Mode: true, rngToolD100: true });
    expect(f.write.mock.calls[2][1].expectedRevision).toBe(1); expect(f.drains.size).toBe(0);
});
it('navigation before derivation and non-owning field requests cannot write', async () => {
    const f = fixture(); expect(() => f.editor.transform(['currentMemo'], value => value)).toThrow('owning');
    const task = f.editor.transform(RNG_FIELDS, value => value); f.fence.abort();
    await expect(task).rejects.toThrow('campaign changed'); expect(f.write).not.toHaveBeenCalled();
});
