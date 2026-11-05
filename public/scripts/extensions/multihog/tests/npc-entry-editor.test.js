import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ identity: { state: 'loaded', chatId: 'campaign', revision: 2, loadToken: 'token' }, signal: { aborted: false },
    capture: vi.fn(), assert: vi.fn(), profile: vi.fn(), run: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../../../multihog/utility-editor-context.js', () => ({ captureUtilityEditorContext: services.capture, assertUtilityEditorContext: services.assert }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
import { createNpcEntryEditor } from '../../../multihog/npc-entry-editor.js';

describe('compact scoped NPC entry editor', () => {
    let snapshot;
    beforeEach(() => {
        vi.resetAllMocks(); services.identity = { state: 'loaded', chatId: 'campaign', revision: 2, loadToken: 'token' }; services.signal = { aborted: false };
        snapshot = { scopeRevision: 3, entry: { id: 'NPC:17', label: 'Sera', content: 'Original', revision: 4, bookRevision: 5 } };
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => ({ ok: true, json: async () => snapshot })));
        services.capture.mockReturnValue({ chat: { chatId: 'campaign', revision: 2 }, globalView: { revision: 6, value: {} }, campaignView: { revision: 7 } });
        services.profile.mockResolvedValue({ id: 'profile', revision: 8 });
        services.run.mockResolvedValue({ output: { bio: 'Revised' } });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('loads authoritative content by compact ID and a loaded-chat token', async () => {
        const editor = await createNpcEntryEditor('NPC:17');
        expect(editor.entry.content).toBe('Original');
        expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ chatId: 'campaign', expectedRevision: 2, loadToken: 'token', entryId: 'NPC:17' });
    });
    it('commits only content with inspected entry, book, scope and chat revisions', async () => {
        const editor = await createNpcEntryEditor('NPC:17');
        const original = editor.entry;
        fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, entry: { ...snapshot.entry, content: 'Revised', revision: 5, bookRevision: 6 } }) });
        expect((await editor.saveContent('Revised')).content).toBe('Revised');
        expect(original.content).toBe('Original');
        expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ entryId: 'NPC:17', expectedEntryRevision: 4, expectedBookRevision: 5, expectedScopeRevision: 3, content: 'Revised', loadToken: 'token' });
        await editor.saveContent('Another');
        expect(JSON.parse(fetch.mock.calls[2][1].body).expectedEntryRevision).toBe(5);
    });
    it('failed writes leave the acknowledged entry untouched', async () => {
        const editor = await createNpcEntryEditor('NPC:17');
        fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Lore changed', code: 'REVISION_CONFLICT' }) });
        await expect(editor.saveContent('Unsaved')).rejects.toThrow('Lore changed');
        expect(editor.entry.content).toBe('Original');
    });
    it('sends only the entry identity, revisions and requested changes to the model service', async () => {
        const editor = await createNpcEntryEditor('NPC:17');
        expect(await editor.generate('Make her patient')).toBe('Revised');
        expect(services.run).toHaveBeenCalledWith(expect.objectContaining({ callerId: 'panel-npc-ai-edit', expectedGlobalRevision: 6, expectedCampaignRevision: 7,
            intent: { kind: 'npc-entry-edit', entryId: 'NPC:17', entryRevision: 4, bookRevision: 5, scopeRevision: 3, instructions: 'Make her patient' } }));
        expect(services.run.mock.calls[0][0]).not.toHaveProperty('messages');
        expect(fetch).toHaveBeenCalledTimes(1);
    });
    it('detaches a loading dialog rather than opening it onto another chat', async () => {
        fetch.mockImplementationOnce(async () => { services.identity = { ...services.identity, chatId: 'other' }; return { ok: true, json: async () => snapshot }; });
        await expect(createNpcEntryEditor('NPC:17')).rejects.toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });
    it('navigation away/back invalidates saves and model requests', async () => {
        const editor = await createNpcEntryEditor('NPC:17');
        services.signal.aborted = true;
        await expect(editor.saveContent('Unsaved')).rejects.toThrow();
        await expect(editor.generate('Change')).rejects.toThrow();
        expect(fetch).toHaveBeenCalledTimes(1); expect(services.run).not.toHaveBeenCalled();
    });
    it('a save while an AI edit runs invalidates its old preview', async () => {
        const editor = await createNpcEntryEditor('NPC:17');
        services.run.mockImplementation(async () => {
            fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ ...snapshot, entry: { ...snapshot.entry, revision: 5, bookRevision: 6, content: 'Manual edit' } }) });
            await editor.saveContent('Manual edit');
            return { output: { bio: 'Old AI edit' } };
        });
        await expect(editor.generate('Change')).rejects.toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(editor.entry.content).toBe('Manual edit');
    });
});
