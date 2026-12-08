import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ Popup: { show: { confirm: vi.fn() } }, POPUP_RESULT: { AFFIRMATIVE: 1, CUSTOM1: 2, CUSTOM2: 3 } }));
const mocks = vi.hoisted(() => ({ read: vi.fn(), identity: vi.fn(() => ({ state: 'loaded', chatId: 'a' })), refresh: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: mocks.read, isDatabaseCampaignActive: () => true }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: mocks.identity }));
vi.mock('../../../multihog/native-agent-configuration.js', () => ({ refreshNativeAgentConfiguration: mocks.refresh }));
import { choosePromptRelease, renderPromptReleaseUi, installPromptReleaseUpdates } from '../../../multihog/prompt-release-ui.js';
import { readFileSync } from 'node:fs';
class Node extends EventTarget { checked = false; style = {}; classList = { toggle: vi.fn() }; setAttribute = vi.fn(); }
afterEach(() => vi.clearAllMocks());
describe('first-party prompt release UI', () => {
    it('binds checkbox choices at popup open, with explicit Select All and automatic-update policy', async () => {
        const boxes = ['sysprompt', 'tracker', 'lorebook', 'world', 'sections'].map(category => Object.assign(new Node(), { dataset: { promptCategory: category } }));
        const all = new Node(), auto = new Node();
        const root = { querySelectorAll: () => boxes, querySelector: key => key === '[data-prompt-all]' ? all : auto };
        const show = vi.fn(async (_title, _html, options) => {
            options.onOpen({ content: root });
            all.checked = true; all.dispatchEvent(new Event('change'));
            boxes[0].checked = false; boxes[0].dispatchEvent(new Event('change'));
            auto.checked = true; auto.dispatchEvent(new Event('change')); return 3;
        });
        expect(await choosePromptRelease({ changedCategories: ['tracker'] }, { show })).toEqual({ categories: ['tracker', 'lorebook', 'world', 'sections'], autoUpdate: true, saveCartridge: false });
        expect(all.checked).toBe(false);
    });
    it('distinguishes changed, custom, cartridge and dismissed actions', async () => {
        const view = { changedCategories: ['world'] };
        expect((await choosePromptRelease(view, { show: async () => 1 })).categories).toEqual(['world']);
        expect((await choosePromptRelease(view, { show: async () => 0 })).categories).toEqual([]);
        expect((await choosePromptRelease(view, { show: async () => 2 })).saveCartridge).toBe(true);
        expect(await choosePromptRelease(view, { show: async () => null })).toBe(null);
    });
    it('renders only acknowledged owning prompt fields, with no settings or runtime bridge', () => {
        const nodes = new Map(['rpg_tracker_core_prompt', 'rpg_tracker_user_prompt_suffix', 'rpg_tracker_router_prompt', 'rpg_tracker_custom_sysprompt', 'rpg_narrator_config_block'].map(id => [id, new Node()]));
        const root = { getElementById: id => nodes.get(id) };
        mocks.read.mockImplementation(component => ({ scopeId: component === 'global-config' ? 'current' : 'a', value: component === 'global-config'
            ? { customSysprompt: false, routerSystemPromptTemplate: 'ACK LORE', fullReviewStateMode: false } : { systemPromptTemplate: 'ACK TRACKER', userPromptSuffix: 'ACK SUFFIX' } }));
        renderPromptReleaseUi(root); expect(nodes.get('rpg_tracker_core_prompt').value).toBe('ACK TRACKER');
        expect(nodes.get('rpg_tracker_router_prompt').value).toBe('ACK LORE'); expect(mocks.refresh).toHaveBeenCalledWith(root);
        for (const [component, options] of mocks.read.mock.calls) expect(options.fields).not.toContain('currentMemo');
        const source = readFileSync(new URL('../../../multihog/prompt-release-ui.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/getSettings|saveSettings|setTimeout|runtimeState/);
    });
    it('exposes retryable failure and never announces success from a failed startup', async () => {
        const button = new Node(), root = { getElementById: () => button }; let ready;
        const report = vi.fn(), render = vi.fn(), notify = vi.fn(), startup = vi.fn(async () => { throw new Error('blocked release'); }), review = vi.fn(async () => {});
        const binding = installPromptReleaseUpdates(root, { create: () => ({ startup, review }), ready: callback => { ready = callback; }, report, render, notify });
        ready(); await vi.waitFor(() => expect(report).toHaveBeenCalled()); expect(render).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
        button.dispatchEvent(new Event('click')); await Promise.resolve(); expect(review).toHaveBeenCalledOnce(); binding.dispose();
        button.dispatchEvent(new Event('click')); expect(review).toHaveBeenCalledOnce();
    });
});
