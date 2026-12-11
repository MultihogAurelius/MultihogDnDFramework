import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppStateClient } from '../../../app-state-client.js';

function createElement() {
    return {
        dataset: {},
        hidden: false,
        style: {},
        setAttribute: vi.fn(),
    };
}

describe('application-state startup barrier', () => {
    beforeEach(() => {
        vi.stubGlobal('document', {
            body: { append: vi.fn() },
            createElement: vi.fn(createElement),
        });
        vi.stubGlobal('window', { addEventListener: vi.fn() });
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            json: async () => ({ healthy: true }),
        })));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('releases queued work once after both documents finish loading', async () => {
        const client = new AppStateClient();
        await client.initialize(() => ({ 'Content-Type': 'application/json' }));
        const listener = vi.fn();
        client.onStartupReady(listener);

        client.markMultihogLoaded();
        await Promise.resolve();
        expect(listener).not.toHaveBeenCalled();

        client.markNativeLoaded();
        await Promise.resolve();
        expect(listener).toHaveBeenCalledTimes(1);

        client.markNativeLoaded();
        client.markMultihogLoaded();
        await Promise.resolve();
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('schedules a late subscriber without reopening the barrier', async () => {
        const client = new AppStateClient();
        await client.initialize(() => ({ 'Content-Type': 'application/json' }));
        client.markNativeLoaded();
        client.markMultihogLoaded();
        const listener = vi.fn();

        client.onStartupReady(listener);
        expect(listener).not.toHaveBeenCalled();
        await Promise.resolve();
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('permits only the exact uncertain mutation to retry and acknowledges that retry before reopening writes', async () => {
        const client = new AppStateClient(); await client.initialize(() => ({})); client.markNativeLoaded(); client.markMultihogLoaded();
        client.beginWrite({ mutationId: 'original' });
        client.failWrite(new Error('Lost acknowledgement'), { mutationId: 'original' });
        expect(client.writable).toBe(false);
        expect(() => client.beginWrite()).toThrow('blocked');
        expect(() => client.beginWrite({ mutationId: 'different' })).toThrow('blocked');
        expect(() => client.beginWrite({ mutationId: 'original' })).not.toThrow();
        expect(client.writable).toBe(false);
        client.finishWrite({ mutationId: 'original' }); expect(client.writable).toBe(true);
    });

    it('never uses the retry allowance to bypass startup or a newer unrelated conflict', async () => {
        const client = new AppStateClient();
        client.failWrite(new Error('uncertain'), { mutationId: 'original' });
        expect(() => client.beginWrite({ mutationId: 'original' })).toThrow('blocked');
        await client.initialize(() => ({})); client.markNativeLoaded(); client.markMultihogLoaded();
        client.beginWrite({ mutationId: 'original' }); client.blockWrites(new Error('A different state conflict'));
        client.finishWrite({ mutationId: 'original' });
        expect(client.writable).toBe(false); expect(() => client.beginWrite({ mutationId: 'original' })).toThrow('blocked');
    });
});
