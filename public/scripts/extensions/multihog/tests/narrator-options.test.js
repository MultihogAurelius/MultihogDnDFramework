import { expect, it, vi } from 'vitest';
import { readNarratorOptions, createNarratorOptionControl, createNarratorOptionViews } from '../../../multihog/narrator-options.js';
import { KNOWN_TOGGLE_DEFAULTS, QUEST_POLICY_DEFAULTS } from '../../../multihog/control-room-contract.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
import { readFileSync } from 'node:fs';
function fixture() {
    const fence = new AbortController(), context = { chat: { chatId: 'original', revision: 8 }, globalView: { revision: 3 }, campaignView: { revision: 2 } };
    const capture = vi.fn(() => context), assert = vi.fn(), flush = vi.fn(async () => {}), mutationId = vi.fn(() => 'option-retry');
    const write = vi.fn(async () => ({ ok: true, chatId: 'original', revisions: { 'global-config': 3, 'campaign-config': 3 } }));
    const control = createNarratorOptionControl({ identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal, capture, assert, flush, mutationId, write });
    return { control, fence, context, capture, assert, flush, mutationId, write };
}
it('unset narrator flags retain shipped CYOA and quest defaults', () => {
    const defaults = buildDefaultSettings().syspromptModules;
    expect(QUEST_POLICY_DEFAULTS).toEqual(Object.fromEntries(Object.keys(QUEST_POLICY_DEFAULTS).map(key => [key, defaults[key]])));
    expect(KNOWN_TOGGLE_DEFAULTS).toEqual(Object.fromEntries(Object.keys(KNOWN_TOGGLE_DEFAULTS).map(key => [key, defaults[key]])));
    const state = readNarratorOptions({ identity: () => ({ state: 'loaded', chatId: 'original' }),
        read: component => ({ scopeId: component === 'campaign-config' ? 'original' : 'current', value: {} }) });
    expect(state.values).toMatchObject({ CYOA_mode: defaults.CYOA_mode, ...QUEST_POLICY_DEFAULTS });
});
it('reads and edits global options while unloaded without capturing a campaign or clearing other defaults', async () => {
    const identity = () => ({ state: 'unloaded', chatId: '' }), fence = new AbortController();
    let narratorDefaults = { narrativePacing: 'downtime', syspromptModules: { loot: false } };
    const read = vi.fn(() => ({ scopeId: 'current', value: { narratorDefaults } }));
    const write = vi.fn(), capture = vi.fn();
    const control = createNarratorOptionControl({ identity, signal: () => fence.signal, write, capture,
        writeDefaults: async derive => { narratorDefaults = derive(narratorDefaults); } });
    expect(readNarratorOptions({ read, identity }).values).toMatchObject({ loot: false, questsDeadlines: true, questsFrustration: true });
    await control.set('questsDeadlines', false);
    expect(narratorDefaults).toEqual({ narrativePacing: 'downtime',
        syspromptModules: { loot: false, questsDeadlines: false, questsFrustration: false } });
    expect(capture).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
});
it('reads effective unlocked activation and quest policies without exposing catalog content', () => {
    const read = vi.fn(component => component === 'campaign-config'
        ? { scopeId: 'original', value: { syspromptModules: { CYOA_mode: false, questsDeadlines: true }, setup: { syspromptSnippetStates: { unlocked: true } } } }
        : { value: { syspromptSnippetDatabase: [{ id: 'unlocked', origin: 'unlocked_base', baseTag: 'CYOA_mode', scope: 'chat', content: 'PRIVATE_PROMPT' }] } });
    const result = readNarratorOptions({ read, identity: () => ({ state: 'loaded', chatId: 'original' }) });
    expect(result.values).toMatchObject({ CYOA_mode: true, questsDeadlines: true, questsShowArchive: true });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_PROMPT'); expect(read.mock.calls[0][1].fields).toEqual(['syspromptModules', 'setup', 'npcRelationshipBars']);
    expect(readNarratorOptions({ read, identity: () => ({ state: 'loading' }) }).available).toBe(false);
});
it.each(['questsDeadlines', 'dungeon_reality_and_hidden_mapping'])('option %s retries keep the original intent, revision context and nonce after uncertain acknowledgement', async key => {
    const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(f.control.set(key, true)).rejects.toThrow('lost acknowledgement');
    await expect(f.control.set(key, false)).rejects.toThrow('pending narrator');
    await f.control.set(key, true);
    expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]); expect(f.capture).toHaveBeenCalledOnce(); expect(f.mutationId).toHaveBeenCalledOnce();
    expect(f.write.mock.calls[0][0]).toEqual([key === 'questsDeadlines' ? { type: 'quest-policy', key, enabled: true } : { type: 'section-enabled', key: `base:${key}`, enabled: true }]);
});
it('mapping checks the captured loaded campaign and revisions before dispatch', async () => {
    const f = fixture(); f.assert.mockImplementation(() => { throw new Error('Campaign revision changed'); });
    await expect(f.control.set('dungeon_reality_and_hidden_mapping', false)).rejects.toThrow('Campaign revision changed');
    expect(f.write).not.toHaveBeenCalled();
    f.fence.abort(); await expect(f.control.set('dungeon_reality_and_hidden_mapping', false)).rejects.toThrow('loaded');
    expect(f.write).not.toHaveBeenCalled();
});
it('navigation during flushing stops dispatch and navigation during acknowledgement cannot publish', async () => {
    const f = fixture(); f.flush.mockImplementation(async () => { f.fence.abort(); });
    await expect(f.control.set('loot', false)).rejects.toThrow('campaign changed'); expect(f.write).not.toHaveBeenCalled();
    const later = fixture(); later.write.mockImplementation(async () => { later.fence.abort(); return {}; });
    expect(await later.control.set('loot', false)).toMatchObject({ detached: true });
});
it('unknown options, overlapping writes and malformed acknowledgements fail closed', async () => {
    const f = fixture(); await expect(f.control.set('forged', true)).rejects.toThrow('loaded'); expect(f.write).not.toHaveBeenCalled();
    f.write.mockResolvedValue({ ok: true, chatId: 'foreign', revisions: {} });
    await expect(f.control.set('loot', false)).rejects.toThrow('Invalid narrator option acknowledgement');
    const other = fixture(); let finish; other.write.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = other.control.set('loot', false); await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    await expect(other.control.set('resting', true)).rejects.toThrow('non-overlapping');
    finish({ ok: true, chatId: 'original', revisions: { 'global-config': 3, 'campaign-config': 3 } }); await pending;
});
class Control extends EventTarget { checked = false; disabled = false; }
it('an unloaded startup disables option controls quietly and a loaded view binds the same DOM', () => {
    const node = new Control(), root = { querySelectorAll: selector => selector === '#rt_onboarding_quests_enabled' ? [node] : [], querySelector: () => null };
    const read = vi.fn(() => ({ available: false })), create = vi.fn(() => ({ isCurrent: () => true })), report = vi.fn();
    const { bind } = createNarratorOptionViews({ read, create, report });
    expect(bind(root)).toBeNull(); expect(node.disabled).toBe(true); expect(create).not.toHaveBeenCalled(); expect(report).not.toHaveBeenCalled();
    read.mockReturnValue({ available: true, chatId: 'original', values: { quests: true } });
    expect(bind(root)).toBeTruthy(); expect(node.disabled).toBe(false); expect(node.checked).toBe(true);
});
it('UI changes publish only after acknowledgement and distinguish saved-view failure from failed writes', async () => {
    const node = new Control(), root = { isConnected: true, querySelectorAll: selector => selector === '#rt_onboarding_quests_enabled' ? [node] : [], querySelector: () => null };
    let enabled = false, busy = false, finish;
    const set = vi.fn(() => { busy = true; return new Promise(resolve => { finish = () => { enabled = true; busy = false; resolve({}); }; }); }), report = vi.fn();
    const read = () => ({ available: true, chatId: 'original', values: { quests: enabled } });
    const onSaved = vi.fn(async () => { throw new Error('view refresh failed'); });
    createNarratorOptionViews({ read, create: () => ({ isCurrent: () => true, isBusy: () => busy, set }), report }).bind(root, { onSaved });
    node.checked = true; node.dispatchEvent(new Event('change')); expect(node.checked).toBe(false); expect(node.disabled).toBe(true); expect(onSaved).not.toHaveBeenCalled();
    finish(); await vi.waitFor(() => expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'view refresh failed' }), true));
    expect(node.checked).toBe(true); expect(node.disabled).toBe(false);
});
function optionRoot(selectors) {
    const nodes = new Map(selectors.map(selector => [selector, new Control()]));
    for (const node of nodes.values()) { node.label = {}; node.closest = () => node.label; }
    const wrappers = new Map(['#rpg_quests_options', '#rpg_quests_frustration_wrap'].map(key => [key, { style: {} }]));
    return { nodes, wrappers, isConnected: true, querySelectorAll: key => nodes.has(key) ? [nodes.get(key)] : [], querySelector: key => wrappers.get(key) || null };
}
it('native and onboarding options share the captured writer, busy state and canonical acknowledgement', async () => {
    const f = fixture(), native = optionRoot(['#rpg_quests_deadlines', '#rpg_quests_frustration']), onboarding = optionRoot(['#rt_onboarding_quests_deadlines']);
    let values = { quests: true, questsDeadlines: true, questsFrustration: true }, finish;
    const create = vi.fn(() => f.control), read = () => ({ available: true, chatId: 'original', values });
    const views = createNarratorOptionViews({ read, create, report: vi.fn() });
    const saved = vi.fn(); views.bind(native, { surface: 'native', onSaved: saved }); views.bind(onboarding);
    f.write.mockImplementation(() => new Promise(resolve => { finish = () => {
        values = { ...values, questsDeadlines: false, questsFrustration: false };
        resolve({ ok: true, chatId: 'original', revisions: { 'global-config': 3, 'campaign-config': 3 } });
    }; }));
    const toggle = native.nodes.get('#rpg_quests_deadlines'); toggle.checked = false; toggle.dispatchEvent(new Event('change'));
    expect(toggle.checked).toBe(true); expect(toggle.disabled).toBe(true); expect(onboarding.nodes.get('#rt_onboarding_quests_deadlines').disabled).toBe(true);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function')); expect(saved).not.toHaveBeenCalled(); finish();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(toggle.disabled).toBe(false); expect(toggle.checked).toBe(false); expect(native.nodes.get('#rpg_quests_frustration').checked).toBe(false);
    expect(onboarding.nodes.get('#rt_onboarding_quests_deadlines').checked).toBe(false); expect(create).toHaveBeenCalledOnce();
    expect(native.wrappers.get('#rpg_quests_frustration_wrap').style.display).toBe('none');
    expect(f.write.mock.calls[0][0]).toEqual([{ type: 'quest-policy', key: 'questsDeadlines', enabled: false }]);
});
it('native unlocked sections stay managed while Persistent Maps remains an editable kill switch', () => {
    const native = optionRoot(['#rpg_sysprompt_mod_loot', '#rpg_sysprompt_mod_dungeon_reality_and_hidden_mapping']);
    const onboarding = optionRoot(['#rt_onboarding_mod_loot']);
    const views = createNarratorOptionViews({ read: () => ({ available: true, chatId: 'original', values: { loot: true, dungeon_reality_and_hidden_mapping: true },
        locked: { loot: true, dungeon_reality_and_hidden_mapping: true } }), create: () => ({ isCurrent: () => true }) });
    views.bind(native, { surface: 'native' }); views.bind(onboarding);
    expect(native.nodes.get('#rpg_sysprompt_mod_loot').disabled).toBe(true);
    expect(native.nodes.get('#rpg_sysprompt_mod_loot').label.title).toContain('Managed in Game Systems');
    expect(native.nodes.get('#rpg_sysprompt_mod_dungeon_reality_and_hidden_mapping').disabled).toBe(false);
    expect(onboarding.nodes.get('#rt_onboarding_mod_loot').disabled).toBe(false);
});
it('native startup stays quiet and preserves its acknowledgement callback when the campaign loads', async () => {
    const native = optionRoot(['#rpg_sysprompt_mod_loot']), f = fixture(), saved = vi.fn(), report = vi.fn();
    let available = false;
    const views = createNarratorOptionViews({ read: () => ({ available, chatId: 'original', values: { loot: true } }), create: () => f.control, report });
    expect(views.bind(native, { surface: 'native', onSaved: saved })).toBeNull(); expect(report).not.toHaveBeenCalled();
    available = true; views.bind(native, { surface: 'native' });
    native.nodes.get('#rpg_sysprompt_mod_loot').checked = false;
    native.nodes.get('#rpg_sysprompt_mod_loot').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce()); expect(report).not.toHaveBeenCalled();
    f.fence.abort(); native.nodes.get('#rpg_sysprompt_mod_loot').dispatchEvent(new Event('change')); expect(f.write).toHaveBeenCalledOnce();
});
it('native sections and quest policies have no settings snapshot or quest-prompt rewrite path', () => {
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const toggles = source.slice(source.indexOf('// Native settings and onboarding'), source.indexOf('// ── CYOA Settings Cog Buttons'));
    expect(toggles).toContain('bindNativeNarratorOptions(document'); expect(toggles).not.toMatch(/getSettings|queueUiFields|commitUiFields/);
    expect(source).not.toContain('refreshQuestPrompt'); expect(source).not.toContain('const _syspromptModDefs');
});
it('a mapping failure arriving after navigation cannot report into the new campaign', async () => {
    const f = fixture(), root = optionRoot(['#rpg_sysprompt_mod_dungeon_reality_and_hidden_mapping']), report = vi.fn();
    let reject;
    f.write.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    const views = createNarratorOptionViews({ read: () => ({ available: true, chatId: 'original', values: { dungeon_reality_and_hidden_mapping: true } }), create: () => f.control, report });
    views.bind(root, { surface: 'native' });
    const node = root.nodes.get('#rpg_sysprompt_mod_dungeon_reality_and_hidden_mapping'); node.checked = false; node.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(reject).toBeTypeOf('function')); f.fence.abort(); reject(new Error('Disconnected'));
    await vi.waitFor(() => expect(f.control.isBusy()).toBe(false)); expect(report).not.toHaveBeenCalled();
});
