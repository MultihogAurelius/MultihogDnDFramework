import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppStateClient, notifyAppStateInspectionFailure } from '../../../app-state-client.js';

function createElement() {
    return {
        dataset: {},
        hidden: false,
        style: {},
        setAttribute: vi.fn(),
        append: vi.fn(),
        querySelector: vi.fn(() => createElement()),
    };
}

describe('application-state startup', () => {
    beforeEach(() => {
        vi.stubGlobal('document', {
            body: { append: vi.fn() },
            createElement: vi.fn(createElement),
        });
        vi.stubGlobal('window', { addEventListener: vi.fn(), confirm: vi.fn(() => true) });
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            json: async () => ({ healthy: true }),
        })));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    async function inspect(client = new AppStateClient(), getHeaders = () => ({})) {
        const toast = vi.fn();
        await client.initialize(getHeaders).catch(error => notifyAppStateInspectionFailure(error, toast, strings => strings[0]));
        return toast;
    }

    it('inspects via uncached GET without a CSRF token', async () => {
        await expect(inspect()).resolves.toHaveProperty('mock.calls', []);
        expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/app-state/status', {
            method: 'GET', cache: 'no-store', credentials: 'same-origin', headers: {},
        });
    });

    it.each([true, false])('refreshes and retries inspection once after a CSRF 403 (retry succeeds: %s)', async succeeds => {
        const forbidden = () => new Response('<pre>ForbiddenError: Invalid CSRF token</pre>', { status: 403 });
        fetch.mockResolvedValueOnce(forbidden())
            .mockResolvedValueOnce(Response.json({ token: 'fresh' }))
            .mockResolvedValueOnce(succeeds ? Response.json({ healthy: true }) : forbidden());

        const toast = await inspect();

        expect(fetch.mock.calls.map(([url]) => url)).toEqual([
            '/api/app-state/status', '/csrf-token', '/api/app-state/status',
        ]);
        expect(fetch).toHaveBeenNthCalledWith(2, '/csrf-token', { cache: 'no-store', credentials: 'same-origin' });
        expect(fetch).toHaveBeenNthCalledWith(3, '/api/app-state/status', expect.objectContaining({
            method: 'GET', headers: { 'X-CSRF-Token': 'fresh' }, credentials: 'same-origin',
        }));
        if (succeeds) expect(toast).not.toHaveBeenCalled();
        else expect(toast).toHaveBeenCalledExactlyOnceWith('Session token expired — please refresh the page', 'Error', expect.any(Object));
        expect(document.body.append).toHaveBeenCalledTimes(succeeds ? 1 : 0);
    });

    it.each([
        [401, { healthy: false }],
        [403, { healthy: false, code: 'APP_STATE_INSPECTION_FAILED' }],
        [500, { error: 'Unexpected server error' }],
        [502, '<html>Bad gateway</html>'],
        [200, { error: 'Unexpected payload' }],
    ])('treats an unrelated HTTP %s response as an inspection error', async (status, body) => {
        fetch.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
        const toast = await inspect();
        expect(toast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('refresh the page'), 'Error', expect.any(Object));
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(document.body.append).not.toHaveBeenCalled();
    });

    it('reports an offline inspection without opening recovery', async () => {
        fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const toast = await inspect();
        expect(toast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Unable to reach'), 'Error', expect.any(Object));
        expect(document.body.append).not.toHaveBeenCalled();
    });

    it.each([
        [200, { healthy: false, error: 'SQLite integrity check failed' }],
        [500, { code: 'APP_STATE_INSPECTION_FAILED', error: 'The database disk image is malformed' }],
    ])('opens recovery when the server reports database failure (HTTP %s)', async (status, body) => {
        fetch.mockResolvedValueOnce(Response.json(body, { status }))
            .mockResolvedValueOnce(Response.json([]));
        const toast = await inspect(new AppStateClient(), () => ({ 'X-CSRF-Token': 'current' }));
        expect(toast).toHaveBeenCalledExactlyOnceWith(body.error, 'Application database recovery required', expect.any(Object));
        expect(document.body.append.mock.calls.map(([element]) => element.id)).toContain('app_state_recovery');
    });

    it.each(['', 'stale'])('protects restore when the CSRF token is "%s"', async initialToken => {
        fetch.mockResolvedValueOnce(Response.json({ healthy: false }))
            .mockResolvedValueOnce(Response.json([{ name: 'backup.sqlite3', size: 1024 }]));
        let token = 'current';
        await inspect(new AppStateClient(), () => ({ 'X-CSRF-Token': token }));
        const overlay = document.body.append.mock.calls[1][0];
        const panel = overlay.append.mock.calls[0][0];
        const container = panel.querySelector.mock.results[0].value;
        const restore = container.append.mock.calls[0][0].append.mock.calls[0][2];

        token = initialToken;
        fetch.mockClear();
        if (initialToken) {
            fetch.mockResolvedValueOnce(Response.json({ code: 'EBADCSRFTOKEN' }, { status: 403 }));
        }
        fetch.mockResolvedValueOnce(Response.json({ token: 'fresh' }))
            .mockResolvedValueOnce(Response.json({ restarting: true }));

        await restore.onclick();

        const url = '/api/app-state/backups/restore';
        expect(fetch.mock.calls.map(([request]) => request)).toEqual(initialToken ? [url, '/csrf-token', url] : ['/csrf-token', url]);
        if (initialToken) {
            expect(fetch).toHaveBeenNthCalledWith(1, url, expect.objectContaining({
                headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': initialToken },
            }));
        }
        expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({
            method: 'POST', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'fresh' },
            body: JSON.stringify({ name: 'backup.sqlite3', confirm: 'RESTORE' }),
        }));
        expect(restore.textContent).toBe('Restarting server…');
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
