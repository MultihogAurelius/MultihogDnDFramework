import { expect, it, vi } from 'vitest';
import { readNarratorOptions, createNarratorOptionControl, bindNarratorOptions } from '../../../multihog/narrator-options.js';
import { KNOWN_TOGGLE_DEFAULTS, QUEST_POLICY_DEFAULTS } from '../../../multihog/control-room-contract.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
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
it('reads effective unlocked activation and quest policies without exposing catalog content', () => {
    const read = vi.fn(component => component === 'campaign-config'
        ? { scopeId: 'original', value: { syspromptModules: { CYOA_mode: false, questsDeadlines: true }, setup: { syspromptSnippetStates: { unlocked: true } } } }
        : { value: { syspromptSnippetDatabase: [{ id: 'unlocked', origin: 'unlocked_base', baseTag: 'CYOA_mode', scope: 'chat', content: 'PRIVATE_PROMPT' }] } });
    const result = readNarratorOptions({ read, identity: () => ({ state: 'loaded', chatId: 'original' }) });
    expect(result.values).toMatchObject({ CYOA_mode: true, questsDeadlines: true, questsShowArchive: true });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_PROMPT'); expect(read.mock.calls[0][1].fields).toEqual(['syspromptModules', 'setup']);
    expect(readNarratorOptions({ read, identity: () => ({ state: 'loading' }) }).available).toBe(false);
});
it('option retries keep the original intent, revision context and nonce after uncertain acknowledgement', async () => {
    const f = fixture(); f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    await expect(f.control.set('questsDeadlines', true)).rejects.toThrow('lost acknowledgement');
    await expect(f.control.set('questsDeadlines', false)).rejects.toThrow('pending narrator');
    await f.control.set('questsDeadlines', true);
    expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]); expect(f.capture).toHaveBeenCalledOnce(); expect(f.mutationId).toHaveBeenCalledOnce();
    expect(f.write.mock.calls[0][0]).toEqual([{ type: 'quest-policy', key: 'questsDeadlines', enabled: true }]);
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
    expect(bindNarratorOptions(root, { read, create, report })).toBeNull(); expect(node.disabled).toBe(true); expect(create).not.toHaveBeenCalled(); expect(report).not.toHaveBeenCalled();
    read.mockReturnValue({ available: true, chatId: 'original', values: { quests: true } });
    expect(bindNarratorOptions(root, { read, create, report })).toBeTruthy(); expect(node.disabled).toBe(false); expect(node.checked).toBe(true);
});
it('UI changes publish only after acknowledgement and distinguish saved-view failure from failed writes', async () => {
    const node = new Control(), root = { isConnected: true, querySelectorAll: selector => selector === '#rt_onboarding_quests_enabled' ? [node] : [], querySelector: () => null };
    let enabled = false, finish;
    const set = vi.fn(() => new Promise(resolve => { finish = () => { enabled = true; resolve({}); }; })), report = vi.fn();
    const read = () => ({ available: true, chatId: 'original', values: { quests: enabled } });
    const onSaved = vi.fn(async () => { throw new Error('view refresh failed'); });
    bindNarratorOptions(root, { read, create: () => ({ isCurrent: () => true, set }), report, onSaved });
    node.checked = true; node.dispatchEvent(new Event('change')); expect(node.checked).toBe(false); expect(node.disabled).toBe(true); expect(onSaved).not.toHaveBeenCalled();
    finish(); await vi.waitFor(() => expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'view refresh failed' }), true));
    expect(node.checked).toBe(true); expect(node.disabled).toBe(false);
});
