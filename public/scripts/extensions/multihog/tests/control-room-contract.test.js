import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { applyControlRoomOperations } from '../../../multihog/control-room-contract.js';

describe('private Control Room draft', () => {
    it('can be changed and discarded without changing its acknowledged source', () => {
        const acknowledged = { customSyspromptLibrary: [], gameSystems: [], customFields: [],
            syspromptModules: { loot: true }, chatSetupLinkEnabled: true, setup: { version: 4 } };
        const before = structuredClone(acknowledged);
        const draft = structuredClone(acknowledged);
        applyControlRoomOperations(draft, [{ type: 'section-enabled', key: 'base:loot', enabled: false }],
            { raw: '<loot>Factory loot rules.</loot>', chatId: 'original' });
        expect(draft.syspromptModules.loot).toBe(false);
        expect(acknowledged).toEqual(before);
    });

    it('does not restore a settings snapshot on cancel or use delayed DOM binding', () => {
        const source = readFileSync(new URL('../game-systems.js', import.meta.url), 'utf8');
        const room = source.slice(source.indexOf('export async function openSystemPromptControlRoom()'));
        expect(room).not.toMatch(/getSettings\(|saveSettings\(|restoreControlRoomSettings|setTimeout\(/);
        expect(room).toContain("await Popup.show.confirm('Discard draft?'");
        expect(room).toContain('await commitControlRoomValues(operations, { context, mutationId })');
        expect(room).toContain('return false;');
    });
});

describe('first-party managed prompt template source', () => {
    beforeEach(() => { vi.resetModules(); vi.unstubAllGlobals(); });
    it('loads shipped templates once and selects the declared dice mode', async () => {
        const fetch = vi.fn(async url => new Response(url.endsWith('sysprompt_legacy.txt') ? 'legacy' : 'tools'));
        vi.stubGlobal('fetch', fetch);
        const service = await import('../../../multihog/prompt-template-service.js');
        expect(await service.loadBasePromptTemplate({ diceFunctionTool: true })).toBe('tools');
        expect(await service.loadBasePromptTemplate({ diceFunctionTool: false })).toBe('legacy');
        expect(fetch).toHaveBeenCalledTimes(2);
    });
    it('fails closed and allows a later retry instead of using a settings copy', async () => {
        const fetch = vi.fn(async () => new Response('missing', { status: 404 }));
        vi.stubGlobal('fetch', fetch);
        const service = await import('../../../multihog/prompt-template-service.js');
        await expect(service.loadBasePromptTemplate({ diceFunctionTool: true })).rejects.toThrow('HTTP 404');
        fetch.mockImplementation(async () => new Response('recovered shipped template'));
        expect(await service.loadBasePromptTemplate({ diceFunctionTool: true })).toBe('recovered shipped template');
    });
});
