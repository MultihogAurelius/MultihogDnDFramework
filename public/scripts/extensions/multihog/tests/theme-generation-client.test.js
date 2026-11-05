import { beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ profile: vi.fn(), run: vi.fn() }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
import { generateTrackerTheme } from '../../../multihog/theme-generation-client.js';

describe('server-owned Theme Wizard intent', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        services.profile.mockResolvedValue({ id: 'theme-profile', revision: 7 });
        services.run.mockResolvedValue({ output: { theme: { '--rt-custom-bg': '#123456' } } });
    });
    it('submits only user intent and inspected IDs/revisions, never a browser prompt or theme snapshot', async () => {
        const view = { revision: 9, value: { customTheme: { private: 'state' }, connectionSource: 'profile' } };
        await expect(generateTrackerTheme({ description: 'An ocean theme', iterate: true, view, headers: { 'X-CSRF-Token': 'test-token' } }))
            .resolves.toEqual({ '--rt-custom-bg': '#123456' });
        const request = services.run.mock.calls[0][0];
        expect(request).toMatchObject({ callerId: 'theme-wizard', purpose: 'Theme Wizard', scope: 'global',
            profileId: 'theme-profile', expectedProfileRevision: 7, expectedGlobalRevision: 9,
            intent: { kind: 'tracker-theme', description: 'An ocean theme', iterate: true }, headers: { 'X-CSRF-Token': 'test-token' } });
        expect(request).not.toHaveProperty('messages');
        expect(request).not.toHaveProperty('policy');
        expect(request).not.toHaveProperty('customTheme');
    });
    it('does not accept an unvalidated generic text result', async () => {
        services.run.mockResolvedValueOnce({ output: { content: '{"--rt-custom-bg":"red"}' } });
        await expect(generateTrackerTheme({ description: 'Ocean', view: { revision: 0, value: {} } }))
            .rejects.toThrow('validated theme');
    });
});
