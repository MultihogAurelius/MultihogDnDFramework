import { beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ profile: vi.fn(), run: vi.fn() }));
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: services.profile }));
vi.mock('../../../multihog/utility-generation-client.js', () => ({ runUtilityGeneration: services.run }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn() }));
import { generateModuleRevision } from '../../../multihog/module-generation-client.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from '../../../multihog/utility-editor-context.js';

describe('server-owned module editor', () => {
    const context = { globalView: { revision: 3, value: {} }, campaignView: { revision: 7, scopeId: 'chat-a' }, chat: { chatId: 'chat-a', revision: 9 } };
    beforeEach(() => {
        vi.clearAllMocks();
        services.profile.mockResolvedValue({ id: 'editor', revision: 2 });
    });
    it.each(['custom-module-edit', 'stock-module-edit'])('submits bounded %s intent and captured revisions, not a prompt', async kind => {
        services.run.mockResolvedValue({ output: { field: { tag: 'CUSTOM' }, prompt: 'Revised' } });
        await generateModuleRevision({ kind, target: 'CUSTOM', draft: 'Draft', description: 'Edit', context });
        const request = services.run.mock.calls[0][0];
        expect(request).toMatchObject({ scope: 'campaign', chatId: 'chat-a', expectedChatRevision: 9,
            expectedGlobalRevision: 3, expectedCampaignRevision: 7, expectedProfileRevision: 2,
            intent: { kind, target: 'CUSTOM', draft: 'Draft', description: 'Edit' } });
        expect(request).not.toHaveProperty('messages');
        expect(request).not.toHaveProperty('policy');
    });
    it('requires a campaign for stock edits before resolving a provider', async () => {
        await expect(generateModuleRevision({ kind: 'stock-module-edit', context: { globalView: context.globalView, chat: null } })).rejects.toThrow('Load a campaign');
        expect(services.profile).not.toHaveBeenCalled();
    });
    it('rejects an unvalidated output', async () => {
        services.run.mockResolvedValue({ output: { content: 'Unvalidated' } });
        await expect(generateModuleRevision({ kind: 'stock-module-edit', context })).rejects.toThrow('validated module');
    });
    it('detects chat navigation and configuration changes without applying the preview', () => {
        let chat = { state: 'loaded', chatId: 'chat-a', revision: 9 };
        let campaign = { scopeId: 'chat-a', revision: 7 };
        const dependencies = { identity: () => chat, read: name => name === 'global-config' ? context.globalView : campaign };
        const captured = captureUtilityEditorContext(dependencies);
        expect(() => assertUtilityEditorContext(captured, dependencies)).not.toThrow();
        campaign = { ...campaign, revision: 8 };
        expect(() => assertUtilityEditorContext(captured, dependencies)).toThrow('editor context changed');
        campaign = { scopeId: 'chat-a', revision: 7 };
        chat = { ...chat, chatId: 'chat-b' };
        expect(() => assertUtilityEditorContext(captured, dependencies)).toThrow('editor context changed');
    });
});
