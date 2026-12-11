import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppStateClient, notifyAppStateInspectionFailure } from '../../../app-state-client.js';
import { registerCsrfTokenSource } from '../../../multihog/api-fetch.js';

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
        registerCsrfTokenSource();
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

    it('reports a CSRF 403 from the read-only health check as a session error', async () => {
        fetch.mockResolvedValueOnce(new Response('<pre>ForbiddenError: Invalid CSRF token</pre>', { status: 403 }));
        const toast = await inspect();

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(toast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Invalid CSRF token'), 'Error', expect.any(Object));
        expect(document.body.append).not.toHaveBeenCalled();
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

    it('replays a SQLite write with the original envelope and leaves a domain conflict for its caller', async () => {
        const client = new AppStateClient();
        await client.initialize(() => ({ 'X-CSRF-Token': 'stale' }));
        fetch.mockResolvedValueOnce(Response.json({ error: 'Invalid CSRF token' }, { status: 403 }))
            .mockResolvedValueOnce(Response.json({ token: 'fresh' }))
            .mockResolvedValueOnce(Response.json({ code: 'REVISION_CONFLICT', revision: 3 }, { status: 409 }));

        const url = '/api/multihog/campaign/commit';
        const envelope = { mutationId: 'original', expectedRevision: 2, operations: [] };
        const response = await client.post(url, envelope, { keepalive: true });
        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toEqual({ code: 'REVISION_CONFLICT', revision: 3 });
        expect(fetch.mock.calls.slice(1).map(([route]) => route)).toEqual([url, '/csrf-token', url]);
        const [, options] = fetch.mock.lastCall;
        expect(options).toMatchObject({ body: JSON.stringify(envelope), keepalive: true, credentials: 'same-origin' });
        expect(options.headers.get('X-CSRF-Token')).toBe('fresh');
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
                headers: expect.any(Headers),
            }));
            expect(fetch.mock.calls[0][1].headers.get('X-CSRF-Token')).toBe(initialToken);
        }
        expect(fetch).toHaveBeenLastCalledWith(url, expect.objectContaining({
            method: 'POST', credentials: 'same-origin',
            headers: expect.any(Headers),
            body: JSON.stringify({ name: 'backup.sqlite3', confirm: 'RESTORE' }),
        }));
        const headers = fetch.mock.lastCall[1].headers;
        expect(headers.get('X-CSRF-Token')).toBe('fresh');
        expect(headers.get('Content-Type')).toBe('application/json');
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
