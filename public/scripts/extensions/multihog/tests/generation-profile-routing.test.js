import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { registerNativeSettingsFlusher } from '../../../native-settings-source.js';
let releaseNative;
beforeEach(() => { releaseNative = registerNativeSettingsFlusher(async () => 1); });
afterEach(() => releaseNative());

import {
    isCombatMemoActive,
    resolveNarratorGenerationProfile,
} from '../../../generation-client.js';

function jsonResponse(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    };
}

describe('first-party Narrator profile routing', () => {
    it('uses a server-owned combat snapshot without slash commands or secret values', async () => {
        const requests = [];
        const fetchImpl = async (url, init = {}) => {
            requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') return jsonResponse(200, { profiles: [{ id: 'combat-fast', name: 'Fast combat', provider: 'openrouter', revision: 2, config: { model: 'fast/model' }, secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } } }] });
            return jsonResponse(200, { ...JSON.parse(init.body), revision: 1 });
        };
        expect(isCombatMemoActive('[COMBAT]\nGoblin, HP 4\n[/COMBAT]')).toBe(true);
        expect(isCombatMemoActive('[COMBAT]END_COMBAT[/COMBAT]')).toBe(false);

        const profileId = await resolveNarratorGenerationProfile({
            settings: {
                enabled: true,
                combatProfileAutoSwitch: true,
                combatConnectionProfileId: 'combat-fast',
                combatCompletionPresetId: 'Fast combat',
                currentMemo: '[COMBAT]\nGoblin, HP 4\n[/COMBAT]',
            },
            connectionProfiles: [{
                id: 'combat-fast', name: 'Fast combat', api: 'openrouter', model: 'fast/model',
                'secret-id': 'named-key',
            }],
            apiMap: { openrouter: { selected: 'openai', source: 'openrouter' } },
            presetsByName: { 'Fast combat': { temp_openai: 0.3, reasoning_effort: 'low' } },
            fetchImpl,
        });

        expect(profileId).toBe('st-combat-narrator');
        expect(requests.map(request => request.url)).toEqual([
            '/api/multihog/profiles',
            '/api/multihog/profiles/save',
        ]);
        expect(requests[1].body).toMatchObject({
            id: 'st-combat-narrator',
            name: 'Combat Narrator: Fast combat',
            provider: 'openrouter',
            config: { model: 'fast/model', stream: true, temperature: 0.3,
                reasoning: { effort: 'low', exclude: true } },
            secretRefs: { apiKey: { key: 'api_key_openrouter', id: 'named-key' } },
        });
        expect(requests.map(request => request.url)).not.toContain('/profile');
        expect(requests.map(request => request.url)).not.toContain('/preset');
        expect(JSON.stringify(requests)).not.toContain('sk-');
    });

    it('does not select auxiliary agent or combat profiles for normal narration', async () => {
        const requests = [];
        const fetchImpl = async (url, init = {}) => {
            requests.push({ url, body: init.body ? JSON.parse(init.body) : null });
            if (url === '/api/multihog/profiles') {
                return jsonResponse(200, { profiles: [
                    { id: 'st-agent-state-tracker', name: 'Tracker', provider: 'openrouter' },
                    { id: 'st-combat-narrator', name: 'Combat', provider: 'openrouter' },
                ] });
            }
            return jsonResponse(200, { ...JSON.parse(init.body), id: 'st-connection', revision: 1 });
        };

        const profileId = await resolveNarratorGenerationProfile({
            settings: { enabled: true, combatProfileAutoSwitch: false },
            connection: { mainApi: 'openai', chatCompletionSource: 'openai', model: 'normal/model' },
            fetchImpl,
        });

        expect(profileId).toBe('st-connection');
        expect(requests[1].body).toMatchObject({
            id: 'st-connection', config: { model: 'normal/model', stream: true },
        });
    });
});
