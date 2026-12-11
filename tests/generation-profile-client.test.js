import { describe, expect, test } from '@jest/globals';
import { deleteGenerationProfile, listGenerationProfiles, saveGenerationProfile, selectableGenerationProfiles } from '../public/scripts/multihog/generation-profile-client.js';
import { registerCsrfTokenSource } from '../public/scripts/multihog/api-fetch.js';

registerCsrfTokenSource(() => ({ 'X-CSRF-Token': 'test-token' }));

const response = (status, body) => ({ status, ok: status < 400, json: async () => body });

describe('first-party saved generation profile contract', () => {
    test('lists uncached profiles and hides only internal snapshots from user selections', async () => {
        let request;
        const profiles = await listGenerationProfiles({ headers: { CSRF: 'token' }, fetchImpl: async (url, init) => {
            request = { url, ...init }; return response(200, { profiles: [
                { id: 'user-profile', name: 'Small model' }, { id: 'st-connection' }, { id: 'st-agent-state-tracker' },
                { id: 'st-combat-narrator' }, { id: 'st-utility-abc' },
            ] });
        } });
        expect(request).toEqual({ url: '/api/multihog/profiles', headers: { CSRF: 'token' }, cache: 'no-store', method: 'GET', credentials: 'same-origin' });
        expect(selectableGenerationProfiles(profiles)).toEqual([{ id: 'user-profile', name: 'Small model' }]);
    });

    test('save carries expected revision, mutation ID and secret references only', async () => {
        let request;
        const profile = { id: 'profile', name: 'Model', provider: 'openai', config: { model: 'test' },
            secretRefs: { apiKey: { key: 'api_key_openai', id: 'named' } }, expectedRevision: 4, mutationId: 'rename' };
        await saveGenerationProfile(profile, { fetchImpl: async (url, init) => {
            request = { url, body: JSON.parse(init.body) }; return response(200, { ...profile, revision: 5 });
        } });
        expect(request).toEqual({ url: '/api/multihog/profiles/save', body: profile });
    });

    test('delete targets the profile ID and revision, not its mutable name', async () => {
        let request;
        await deleteGenerationProfile({ id: 'profile', name: 'Mutable', revision: 5, mutationId: 'remove' }, {
            fetchImpl: async (url, init) => {
                request = { url, body: JSON.parse(init.body) }; return response(200, { deleted: true });
            },
        });
        expect(request).toEqual({ url: '/api/multihog/profiles/delete', body: { id: 'profile', expectedRevision: 5, mutationId: 'remove' } });
    });

    test('a revision conflict is surfaced without any automatic retry', async () => {
        let attempts = 0;
        await expect(saveGenerationProfile({ id: 'profile', expectedRevision: 1 }, {
            fetchImpl: async () => { attempts++; return response(409, { code: 'REVISION_CONFLICT', error: 'Changed elsewhere' }); },
        })).rejects.toMatchObject({ code: 'REVISION_CONFLICT', status: 409, message: 'Changed elsewhere' });
        expect(attempts).toBe(1);
    });
});
