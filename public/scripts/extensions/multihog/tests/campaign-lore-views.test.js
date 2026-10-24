import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createCampaignLoreViews } from '../../../multihog/campaign-lore-views.js';

function fixture() {
    let target = { chatId: 'chat-a', scopeId: 'scope-a', signal: new AbortController().signal };
    const response = { chatId: 'chat-a', scopeId: 'scope-a', chatRevision: 3, sites: [
        { entryId: 'LOC:1', document: { site: 'Ward' }, bookRevision: 2, siteRoot: 'Ward' },
    ], currentLocation: 'Ward', entries: [{ id: 'NPC:2', label: 'Sera', content: 'Captain.' }] };
    const request = vi.fn(async () => ({ ok: true, json: async () => response }));
    return { response, request, views: createCampaignLoreViews({ context: () => target, request, headers: () => ({}) }),
        navigate() { target = { chatId: 'chat-b', scopeId: 'scope-b' }; }, clear() { target = null; } };
}

describe('captured campaign lore views', () => {
    it('requests only an immutable chat ID and uses the separate scoped map and presence views', async () => {
        const f = fixture();
        expect(await f.views.maps()).toBe(f.response);
        expect(await f.views.presentNpcs()).toEqual(f.response.entries);
        expect(f.request.mock.calls.map(([url]) => url)).toEqual(['/api/multihog/maps/list', '/api/multihog/lore/present-npcs']);
        for (const [, init] of f.request.mock.calls) expect(JSON.parse(init.body)).toEqual({ chatId: 'chat-a' });
    });
    it('does not infer a campaign or request global books before a campaign is loaded', async () => {
        const f = fixture(); f.clear();
        expect(await f.views.maps()).toEqual({ sites: [], currentLocation: '' });
        expect(await f.views.presentNpcs()).toEqual([]); expect(f.request).not.toHaveBeenCalled();
    });
    it('rejects foreign identities, malformed rows and duplicate IDs rather than reporting an empty result', async () => {
        for (const mutate of [r => r.chatId = 'foreign', r => r.scopeId = 'foreign', r => r.chatRevision = 0,
            r => r.sites = null, r => r.sites.push(r.sites[0]), r => r.sites[0].bookRevision = 0,
            r => r.sites[0].document = [], r => r.sites = [null]]) {
            const f = fixture(); mutate(f.response); await expect(f.views.maps()).rejects.toThrow('Invalid campaign lore view');
        }
        const f = fixture(); f.response.entries[0].content = null;
        await expect(f.views.presentNpcs()).rejects.toThrow('Invalid campaign lore view rows');
    });
    it('rejects late success and failure after navigation without adopting either into the new campaign', async () => {
        for (const failed of [false, true]) {
            const f = fixture(); let finish;
            f.request.mockImplementationOnce(() => new Promise((resolve, reject) => {
                finish = () => failed ? reject(new Error('offline')) : resolve({ ok: true, json: async () => f.response });
            }));
            const pending = f.views.maps(); f.navigate(); finish();
            await expect(pending).rejects.toMatchObject({ code: 'CAMPAIGN_CHANGED' });
        }
    });
    it('propagates a current-campaign read error instead of inventing empty lore', async () => {
        const f = fixture(); f.request.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Unavailable', code: 'RECOVERY_REQUIRED' }) });
        await expect(f.views.presentNpcs()).rejects.toMatchObject({ code: 'RECOVERY_REQUIRED', message: 'Unavailable' });
    });
});
