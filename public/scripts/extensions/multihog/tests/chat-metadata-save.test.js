import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearChatIdentity, failChatLoad, getChatIdentity, saveSqliteChatMetadata,
    saveSqliteChatSnapshot, setLoadedChatIdentity } from '../../../chat-state-client.js';

describe('SQLite chat metadata saves', () => {
    const identity = { chatId: 'chat-a', name: 'A', revision: 1, loadToken: 'token-a' };
    beforeEach(() => {
        setLoadedChatIdentity(identity);
        vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
            const body = JSON.parse(options.body);
            return { ok: true, json: async () => ({ chatId: body.chatId,
                revision: body.expectedRevision + 1, loadToken: `token-${body.expectedRevision + 1}` }) };
        }));
    });
    afterEach(() => { clearChatIdentity(); vi.unstubAllGlobals(); });

    it('writes metadata without a message snapshot and captures the requested data before queueing', async () => {
        const metadata = { persona: 'Cormac.png', custom: { note: 'original' } };
        const saved = saveSqliteChatMetadata({ metadata });
        metadata.custom.note = 'changed';
        await saved;
        const [url, options] = fetch.mock.calls[0];
        expect(url).toBe('/api/chats/commit');
        const body = JSON.parse(options.body);
        expect(body.operations).toEqual([{ type: 'metadata.replace', metadata: {
            persona: 'Cormac.png', custom: { note: 'original' },
        } }]);
        expect(body).not.toHaveProperty('chat');
        expect(body).not.toHaveProperty('clearConfirmation');
    });

    it('serializes snapshot and metadata saves against successive acknowledged revisions', async () => {
        await Promise.all([
            saveSqliteChatSnapshot({ messages: [], metadata: {} }),
            saveSqliteChatMetadata({ metadata: { persona: 'Cormac.png' } }),
        ]);
        const bodies = fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
        expect(bodies.map(body => body.expectedRevision)).toEqual([1, 2]);
        expect(bodies[1].loadToken).toBe('token-2');
        expect(getChatIdentity().revision).toBe(3);
    });

    it('never redirects queued metadata into another chat or restores old identity after navigation', async () => {
        let respond;
        fetch.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
        const first = saveSqliteChatMetadata({ metadata: { persona: 'A' } });
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        const queued = saveSqliteChatMetadata({ metadata: { persona: 'A2' } });
        const rejected = expect(queued).rejects.toThrow('active chat changed');
        setLoadedChatIdentity({ chatId: 'chat-b', name: 'B', revision: 9, loadToken: 'token-b' });
        respond({ ok: true, json: async () => ({ chatId: 'chat-a', revision: 2, loadToken: 'new-a' }) });
        await first;
        await rejected;
        expect(fetch).toHaveBeenCalledOnce();
        expect(getChatIdentity()).toMatchObject({ chatId: 'chat-b', revision: 9 });
    });

    it('blocks failed loads and stale writers', async () => {
        failChatLoad(new Error('failed'));
        await expect(saveSqliteChatMetadata({ metadata: {} })).rejects.toMatchObject({ code: 'LOAD_TOKEN_REQUIRED' });
        expect(fetch).not.toHaveBeenCalled();
        setLoadedChatIdentity(identity);
        fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ code: 'REVISION_CONFLICT' }) });
        await expect(saveSqliteChatMetadata({ metadata: {} })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(getChatIdentity().state).toBe('conflict');
    });

    it('routes the core metadata API separately without cancelling pending message saves', () => {
        const source = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        expect(source).toContain('saveChatConditional({ metadataOnly: true })');
        expect(source).toContain('if (!metadataOnly) cancelDebouncedChatSave();');
        expect(source).toContain('await saveSqliteChatMetadata(metadataSave)');
    });
});
