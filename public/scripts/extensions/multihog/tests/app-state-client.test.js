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
});
