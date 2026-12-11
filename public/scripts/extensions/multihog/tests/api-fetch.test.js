import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { multihogFetch, multihogFetchJson, registerCsrfTokenSource } from '../../../multihog/api-fetch.js';

const endpoint = '/api/multihog/example';
const ok = () => Response.json({ ok: true });
const csrf = message => Response.json({ code: 'EBADCSRFTOKEN', error: message }, { status: 403 });
const tokenSent = ({ headers }) => new Headers(headers).get('X-CSRF-Token');

describe('Multihog API transport', () => {
    let token;
    beforeEach(() => {
        token = 'live-token';
        registerCsrfTokenSource(() => ({ 'X-CSRF-Token': token, 'X-Host-Header': 'live' }), value => { token = value; });
        vi.stubGlobal('fetch', vi.fn(async () => ok()));
    });
    afterEach(() => vi.unstubAllGlobals());

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('uses live headers and same-origin credentials for %s', async method => {
        await multihogFetch(endpoint, { method, headers: [['x-csrf-token', 'stale'], ['X-Caller-Header', 'caller']], credentials: 'omit' });
        expect(fetch).toHaveBeenCalledTimes(1);
        const [url, options] = fetch.mock.lastCall;
        expect(url).toBe(endpoint);
        expect(options).toMatchObject({ method, credentials: 'same-origin' });
        expect(tokenSent(options)).toBe('live-token');
        expect(options.headers.get('x-host-header')).toBe('live');
        expect(options.headers.get('x-caller-header')).toBe('caller');
    });

    it('shares an early bootstrap and sends the mutations only after it succeeds', async () => {
        token = undefined;
        let complete;
        fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
        const first = multihogFetch(endpoint, { method: 'POST' });
        const second = multihogFetch(endpoint, { method: 'POST' });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/csrf-token']);
        complete(Response.json({ token: 'bootstrapped' }));
        await Promise.all([first, second]);
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/csrf-token', endpoint, endpoint]);
        expect(fetch.mock.calls.slice(1).map(([, options]) => tokenSent(options))).toEqual(['bootstrapped', 'bootstrapped']);
        expect(token).toBe('bootstrapped');
    });

    it('shares one refresh across both overlapping and delayed CSRF rejections', async () => {
        let completeRefresh, rejectLate;
        const refresh = new Promise(resolve => { completeRefresh = resolve; });
        const late = new Promise(resolve => { rejectLate = resolve; });
        const body = JSON.stringify({ mutationId: 'original-envelope' });
        fetch.mockImplementation(async (url, options) => {
            if (url === '/csrf-token') return refresh;
            if (tokenSent(options) === 'fresh') return ok();
            if (url.endsWith('late')) return late;
            return new Response('Invalid CSRF token', { status: 403 });
        });

        const first = multihogFetch(endpoint, { method: 'POST', body });
        const second = multihogFetch(endpoint + '/second', { method: 'POST', body });
        const third = multihogFetch(endpoint + '/late', { method: 'POST', body });
        await vi.waitFor(() => expect(fetch.mock.calls.filter(([url]) => url === '/csrf-token')).toHaveLength(1));
        completeRefresh(Response.json({ token: 'fresh' }));
        await expect(Promise.all([first, second])).resolves.toEqual([expect.objectContaining({ ok: true }), expect.objectContaining({ ok: true })]);
        rejectLate(csrf('Invalid CSRF token'));
        await expect(third).resolves.toMatchObject({ ok: true });
        expect(fetch.mock.calls.filter(([url]) => url === '/csrf-token')).toHaveLength(1);
        expect(fetch.mock.calls.filter(([url]) => url !== '/csrf-token').map(([, options]) => [tokenSent(options), options.body]))
            .toEqual([['live-token', body], ['live-token', body], ['live-token', body], ['fresh', body], ['fresh', body], ['fresh', body]]);
    });

    it('throws the final CSRF error after one replay, even after bootstrap', async () => {
        token = '';
        fetch.mockResolvedValueOnce(Response.json({ token: 'bootstrapped' }))
            .mockResolvedValueOnce(csrf('Invalid CSRF token'))
            .mockResolvedValueOnce(Response.json({ token: 'refreshed' }))
            .mockResolvedValueOnce(new Response('<p>CSRF validation failed again.</p>', { status: 403 }));
        await expect(multihogFetch(endpoint, { method: 'POST' }))
            .rejects.toMatchObject({ message: 'CSRF validation failed again.', status: 403, isCsrfError: true });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/csrf-token', endpoint, '/csrf-token', endpoint]);
    });

    it('keeps ordinary HTTP responses available and surfaces their original error details in JSON mode', async () => {
        fetch.mockResolvedValueOnce(Response.json({ error: 'Forbidden' }, { status: 403 }))
            .mockResolvedValueOnce(Response.json({ error: 'Revision conflict', code: 'REVISION_CONFLICT', details: { revision: 3 } }, { status: 409 }));
        const response = await multihogFetch(endpoint, { method: 'POST' });
        await expect(response.json()).resolves.toEqual({ error: 'Forbidden' });
        await expect(multihogFetchJson(endpoint, { method: 'POST' })).rejects.toMatchObject({
            status: 409, message: 'Revision conflict', code: 'REVISION_CONFLICT', details: { revision: 3 }, isCsrfError: false,
        });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([endpoint, endpoint]);
    });

    it('surfaces the CSRF rejection when token refresh fails and lets the next call refresh again', async () => {
        fetch.mockResolvedValueOnce(csrf('Session CSRF token rejected'))
            .mockResolvedValueOnce(new Response('Sign in again', { status: 401 }))
            .mockResolvedValueOnce(csrf('Session CSRF token rejected'))
            .mockResolvedValueOnce(Response.json({ token: 'renewed' }));
        await expect(multihogFetch(endpoint, { method: 'POST' })).rejects.toMatchObject({
            status: 403, isCsrfError: true, message: 'Session CSRF token rejected',
            cause: expect.objectContaining({ status: 401, message: 'Sign in again' }),
        });
        await expect(multihogFetchJson(endpoint, { method: 'POST' })).resolves.toEqual({ ok: true });
        expect(fetch.mock.calls.map(([url]) => url)).toEqual([endpoint, '/csrf-token', endpoint, '/csrf-token', endpoint]);
    });

    it('passes through third-party requests without adding local credentials or headers', async () => {
        const url = 'https://external.example/api/upload';
        const options = { method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer example' } };
        await multihogFetch(url, options);
        expect(fetch).toHaveBeenCalledExactlyOnceWith(url, options);
    });
});
