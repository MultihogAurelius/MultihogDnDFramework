import { afterEach, describe, expect, it, vi } from 'vitest';

import { clearChatIdentity, setLoadedChatIdentity } from '../../../chat-state-client.js';
import { sendAgentTurn, sendStateRequest } from '../llm-client.js';

const originalGetContext = globalThis.SillyTavern.getContext;
const originalFetch = globalThis.fetch;

function response(status, body) {
    return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function serverContext(overrides = {}) {
    return {
        ...originalGetContext(),
        mainApi: 'openai',
        chatCompletionSettings: { chat_completion_source: 'openrouter' },
        getChatCompletionModel: () => 'test/model',
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
        extensionSettings: { connectionManager: { profiles: [] } },
        ...overrides,
    };
}

function utilityFetch(output, capture = {}) {
    return vi.fn(async (url, init = {}) => {
        if (url === '/api/multihog/profiles') {
            return response(200, { profiles: [] });
        }
        if (url === '/api/multihog/profiles/save') {
            capture.profile = JSON.parse(init.body);
            return response(200, { ...capture.profile, revision: 1 });
        }
        if (url === '/api/multihog/utility/start') {
            capture.start = JSON.parse(init.body);
            return response(202, { runId: 'utility-1', status: 'queued' });
        }
        if (url === '/api/multihog/utility/utility-1') {
            return response(200, { id: 'utility-1', status: 'succeeded', output });
        }
        return response(500, { error: `Unexpected request: ${url}` });
    });
}

afterEach(() => {
    globalThis.SillyTavern.getContext = originalGetContext;
    globalThis.fetch = originalFetch;
    clearChatIdentity();
});

describe('server-owned Multihog utility requests', () => {
    it('never calls generateRaw and binds the request to the loaded chat revision', async () => {
        const generateRaw = vi.fn();
        const capture = {};
        globalThis.SillyTavern.getContext = () => serverContext({ generateRaw });
        globalThis.fetch = utilityFetch({ content: 'Hyperion Blackwood: a grim mercenary...' }, capture);
        setLoadedChatIdentity({ chatId: 'chat-1', name: 'Campaign', revision: 4, loadToken: 'load-4' });

        const result = await sendStateRequest(
            { connectionSource: 'default' },
            'system prompt',
            'user prompt',
            null,
            { callerId: 'character-creator-persona-bio', debugSource: 'Character Creator' },
        );

        expect(generateRaw).not.toHaveBeenCalled();
        expect(result).toBe('Hyperion Blackwood: a grim mercenary...');
        expect(capture.start).toMatchObject({
            callerId: 'character-creator-persona-bio', purpose: 'Character Creator',
            scope: 'campaign', chatId: 'chat-1', expectedChatRevision: 4,
            profileId: capture.profile.id, expectedProfileRevision: 1,
            messages: [
                { role: 'system', content: 'system prompt' },
                { role: 'user', content: 'user prompt' },
            ],
        });
        expect(capture.profile.id).toMatch(/^st-utility-[a-f0-9]{64}$/);
    });

    it('declares preferred structured output with server-side text fallback', async () => {
        const capture = {};
        globalThis.SillyTavern.getContext = () => serverContext();
        globalThis.fetch = utilityFetch({ content: '{"ok":true}', structuredFallback: true }, capture);

        await expect(sendStateRequest(
            { connectionSource: 'default' }, 'system', 'user', null,
            { scope: 'global', callerId: 'theme-wizard', jsonSchema: { name: 'theme', value: { type: 'object' } } },
        )).resolves.toBe('{"ok":true}');
        expect(capture.start.policy).toEqual({
            macroExpansion: 'literal',
            outputCleanup: 'none',
            providerStreaming: true,
            structuredOutput: 'prefer',
            jsonSchema: { type: 'object' },
            schemaName: 'theme',
            strictSchema: true,
        });
    });

    it('preserves literal user macros because the server does not run ST substitution', async () => {
        const capture = {};
        globalThis.SillyTavern.getContext = () => serverContext();
        globalThis.fetch = utilityFetch({ content: "Give {{user}}'s history to {{user}}." }, capture);
        await expect(sendStateRequest(
            { connectionSource: 'default' }, '{{user}} must remain literal', 'Write {{user}}', null,
            { scope: 'global', outputCleanup: 'template-persona', templatePersonaNames: ['Alice'] },
        )).resolves.toBe("Give {{user}}'s history to {{user}}.");
        expect(capture.start.messages[0].content).toBe('{{user}} must remain literal');
        expect(capture.start.messages[1].content).toBe('Write {{user}}');
        expect(capture.start.policy).toMatchObject({ macroExpansion: 'literal',
            outputCleanup: 'template-persona', templatePersonaNames: ['Alice'] });
    });

    it.each(['state', 'agent'])('captures the original campaign before %s profile resolution yields', async kind => {
        const capture = {};
        globalThis.SillyTavern.getContext = () => serverContext();
        const respond = utilityFetch({ content: 'original result' }, capture);
        globalThis.fetch = vi.fn(async (url, init) => {
            if (url === '/api/multihog/profiles') {
                setLoadedChatIdentity({ chatId: 'chat-new', name: 'New', revision: 20, loadToken: 'new' });
            }
            return respond(url, init);
        });
        setLoadedChatIdentity({ chatId: 'chat-original', name: 'Original', revision: 4, loadToken: 'original' });
        if (kind === 'state') await sendStateRequest({}, 'system', 'user', null, { scope: 'campaign' });
        else await sendAgentTurn({}, [{ role: 'user', content: 'user' }], null, null, { scope: 'campaign' });
        expect(capture.start).toMatchObject({ chatId: 'chat-original', expectedChatRevision: 4 });
    });

    it('does not present reasoning as a utility answer', async () => {
        globalThis.SillyTavern.getContext = () => serverContext();
        globalThis.fetch = utilityFetch({ content: '', reasoning: 'Private deliberation, not output.' });
        await expect(sendStateRequest({}, 'system', 'user', null, { scope: 'global' })).resolves.toBe('');
    });

    it('returns normalized tool calls for multi-turn agent utilities', async () => {
        const capture = {};
        globalThis.SillyTavern.getContext = () => serverContext();
        globalThis.fetch = utilityFetch({
            content: '', reasoning: 'checking',
            toolCall: { id: 'call-1', name: 'read_entry', rawArguments: '{"id":"NPC:12"}' },
        }, capture);
        const result = await sendAgentTurn(
            { connectionSource: 'default' },
            [{ role: 'user', content: 'Read Sera.' }],
            [{ type: 'function', function: { name: 'read_entry', parameters: { type: 'object' } } }],
        );
        expect(result).toEqual({
            content: '', reasoning: 'checking',
            toolCall: {
                id: 'call-1', name: 'read_entry', rawArguments: '{"id":"NPC:12"}',
                args: { id: 'NPC:12' }, argumentError: null,
            },
        });
        expect(capture.start.tools[0].function.name).toBe('read_entry');
    });

    it('fails closed for obsolete browser-owned raw connection modes', async () => {
        globalThis.SillyTavern.getContext = () => serverContext();
        globalThis.fetch = utilityFetch({ content: '' });
        await expect(sendStateRequest(
            { connectionSource: 'ollama' }, 'system', 'user', null, { scope: 'global' },
        )).rejects.toThrow('ollama browser connection mode is not available');
    });
});
