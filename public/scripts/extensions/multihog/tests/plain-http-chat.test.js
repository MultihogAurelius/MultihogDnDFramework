import { createHash, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearChatIdentity, createSqliteChat, getChatIdentity } from '../../../chat-state-client.js';
import { resolveUtilityGenerationProfile, startServerGeneration } from '../../../generation-client.js';
import { registerNativeSettingsFlusher } from '../../../native-settings-source.js';

// Node does not load the browser library bundle. Use the same SHA-256 dependency it exports.
vi.mock('../../../../lib.js', async () => ({ sha256: (await import('js-sha256')).sha256 }));

const plainHttpCrypto = { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) };
const uuidV4 = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

beforeEach(() => registerNativeSettingsFlusher(async () => 1));

afterEach(() => {
    clearChatIdentity();
    vi.unstubAllGlobals();
});

it('creates a SQLite chat and uses its load token to start generation over plain HTTP', async () => {
    vi.stubGlobal('crypto', plainHttpCrypto);
    const fetchImpl = vi.fn(async (url, init) => {
        const request = JSON.parse(init.body);
        if (url === '/api/chats/create') {
            expect(request).toMatchObject({ chatId: uuidV4, mutationId: uuidV4, messages: [{ message_id: uuidV4 }] });
            return Response.json({ chatId: request.chatId, name: request.name, revision: 1, loadToken: 'created-token' });
        }
        expect(url).toBe('/api/generation/start');
        expect(request).toMatchObject({ chatId: getChatIdentity().chatId, loadToken: 'created-token', expectedRevision: 1, mutationId: uuidV4 });
        return Response.json({ runId: 'run', chatId: request.chatId, revision: 2, loadToken: 'created-token' });
    });
    vi.stubGlobal('fetch', fetchImpl);

    await createSqliteChat({ kind: 'character', ownerKey: 'fixture', name: 'Campaign', messages: [{ mes: 'Welcome' }] });
    const generation = await startServerGeneration({ text: 'Hello', pollIntervalMs: 0,
        eventSourceFactory: () => ({ addEventListener() {}, removeEventListener() {}, close() {} }) });
    generation.close();
    expect(generation.runId).toBe('run');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it('keeps the existing utility profile ID when SubtleCrypto is unavailable', async () => {
    vi.stubGlobal('crypto', plainHttpCrypto);
    const profileKey = 'portrait-ä';
    const profileId = 'st-utility-' + createHash('sha256').update(profileKey).digest('hex');
    const fetchImpl = vi.fn(async (url, init) => {
        if (url === '/api/multihog/profiles') return Response.json({ profiles: [] });
        expect(url).toBe('/api/multihog/profiles/save');
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({ id: profileId, mutationId: uuidV4 });
        return Response.json({ ...body, revision: 1 });
    });

    const profile = await resolveUtilityGenerationProfile({ profileKey, fetchImpl, context: {
        mainApi: 'openai', chatCompletionSettings: { chat_completion_source: 'openrouter', openrouter_model: 'test/model' },
        getChatCompletionModel: settings => settings.openrouter_model,
    } });
    expect(profile.id).toBe(profileId);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
});
