import { expect, it, vi } from 'vitest';
import { bindConnectionControls } from '../../../multihog/connection-controls.js';
import { AGENT_CONNECTION_SETUPS } from '../src/state/connection-setups.js';
import { CONNECTION_PREFERENCE_FIELDS } from '../../../multihog/connection-preferences-contract.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
class Node extends EventTarget {
    value = ''; disabled = false; checked = false; style = {}; options = []; textContent = '';
    appendChild(node) { this.options.push(node); }
    replaceChildren(...nodes) { this.options = nodes; }
}
function fixture(initialReady = true) {
    const nodes = new Map(), fence = new AbortController(); let ready = initialReady, startup, busy = false;
    const defaults = buildDefaultSettings(), values = Object.fromEntries(CONNECTION_PREFERENCE_FIELDS.map(key => [key, defaults[key]]));
    for (const def of AGENT_CONNECTION_SETUPS) for (const selector of Object.values(def.ui)) nodes.set(selector, new Node());
    for (const selector of ['#rpg_tracker_combat_profile_auto_switch', '#rpg_combat_connection_profile', '#rpg_combat_completion_preset', '#rpg_combat_profile_group', '#rpg_connection_apply_all_source', '#rpg_connection_apply_all_btn']) nodes.set(selector, new Node());
    for (const def of AGENT_CONNECTION_SETUPS) nodes.get(def.ui.source).options = ['default', 'profile'].map(value => ({ value }));
    const root = { isConnected: true, querySelector: selector => nodes.get(selector), createElement: () => new Node() };
    const owner = { isBusy: () => busy, set: vi.fn(async (key, value) => { values[key] = value; return {}; }),
        applyAll: vi.fn(async () => ({ sourceLabel: 'State Tracker', appliedCount: 9 })) };
    const catalog = vi.fn(async () => ({ profiles: [{ id: 'saved', name: 'Small model', revision: 1 }], completionPresets: ['Careful'] }));
    const report = vi.fn(), notify = vi.fn(), create = vi.fn(() => owner);
    const options = { read: () => values, create, catalog, ready: () => ready, onReady: fn => { startup = fn; return () => {}; },
        signal: () => fence.signal, subscribe: () => () => {}, report, notify };
    const bind = () => bindConnectionControls(root, options);
    return { nodes, root, owner, catalog, options, values, report, notify, create, fence, bind,
        start() { ready = true; startup(); }, busy(value) { busy = value; } };
}
it('startup does not await or save an empty catalog and all drawers populate when native readiness arrives', async () => {
    const f = fixture(false), binding = f.bind();
    expect(f.catalog).not.toHaveBeenCalled(); expect(f.nodes.get('#rpg_tracker_connection_source').disabled).toBe(true);
    expect(f.owner.set).not.toHaveBeenCalled(); f.start(); await binding.reload();
    expect(f.catalog).toHaveBeenCalledOnce(); expect(f.nodes.get('#rt-character-creation-connection-profile').options.map(row => row.value)).toEqual(['', 'saved']);
    expect(f.nodes.get('#rpg_tracker_completion_preset').options.map(row => row.value)).toEqual(['', 'Careful']);
    expect(f.report).not.toHaveBeenCalled(); expect(f.nodes.get('#rpg_tracker_connection_source').disabled).toBe(false);
});
it('missing selections stay visible, failed catalog reads dispatch nothing, and focus retries', async () => {
    const f = fixture(); f.values.connectionProfileId = 'missing'; f.values.completionPresetId = 'Old'; f.catalog.mockRejectedValueOnce(new Error('offline'));
    const binding = f.bind(); await binding.reload();
    const profile = f.nodes.get('#rpg_tracker_connection_profile'), preset = f.nodes.get('#rpg_tracker_completion_preset');
    expect(profile.value).toBe('missing'); expect(preset.value).toBe('Old');
    profile.dispatchEvent(new Event('change')); expect(f.owner.set).not.toHaveBeenCalled(); expect(f.report).not.toHaveBeenCalled();
    profile.dispatchEvent(new Event('focus')); await binding.reload();
    expect(profile.options.at(-1).textContent).toContain('Unavailable saved profile'); expect(profile.value).toBe('missing');
    expect(preset.options.at(-1).textContent).toContain('Unavailable preset');
});
it('a choice retains its canonical display and locks all controls until acknowledgement', async () => {
    const f = fixture(), binding = f.bind(); await binding.reload(); let finish;
    f.owner.set.mockImplementation((key, value) => { f.busy(true); return new Promise(resolve => { finish = () => { f.values[key] = value; f.busy(false); resolve({}); }; }); });
    const source = f.nodes.get('#rpg_tracker_connection_source'); source.value = 'profile'; source.dispatchEvent(new Event('change'));
    expect(source.value).toBe('default'); expect(source.disabled).toBe(true); expect(f.nodes.get('#rt-character-creation-connection-profile').disabled).toBe(true);
    finish(); await vi.waitFor(() => expect(source.disabled).toBe(false)); expect(source.value).toBe('profile');
    expect(f.nodes.get('#rpg_tracker_profile_group').style.display).toBe(''); expect(f.owner.set).toHaveBeenCalledWith('connectionSource', 'profile');
});
it('Apply to All reports success only after acknowledgement and excludes an unusable source', async () => {
    const f = fixture(), binding = f.bind(); await binding.reload(); let finish;
    const button = f.nodes.get('#rpg_connection_apply_all_btn');
    f.owner.applyAll.mockImplementation(() => { f.busy(true); return new Promise(resolve => { finish = () => { f.busy(false); resolve({ sourceLabel: 'State Tracker', appliedCount: 9 }); }; }); });
    button.dispatchEvent(new Event('click')); expect(f.notify).not.toHaveBeenCalled(); expect(button.disabled).toBe(true);
    finish(); await vi.waitFor(() => expect(f.notify).toHaveBeenCalledOnce()); expect(f.owner.applyAll).toHaveBeenCalledWith('state_tracker');
    f.values.connectionSource = 'profile'; f.values.connectionProfileId = 'missing'; binding.refresh(); expect(button.disabled).toBe(true);
});
it('Combat and Character Creation selectors use the shared owner and late failures cannot toast into a new view', async () => {
    const f = fixture(), binding = f.bind(); await binding.reload();
    const preset = f.nodes.get('#rt-character-creation-completion-preset'); preset.value = 'Careful'; preset.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(f.owner.set).toHaveBeenCalledWith('characterCreationCompletionPresetId', 'Careful'));
    const combat = f.nodes.get('#rpg_tracker_combat_profile_auto_switch'); combat.checked = true; combat.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(f.owner.set).toHaveBeenCalledWith('combatProfileAutoSwitch', true));
    let reject; f.owner.set.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    preset.value = ''; preset.dispatchEvent(new Event('change')); f.fence.abort(); reject(new Error('late failure'));
    await Promise.resolve(); expect(f.report).not.toHaveBeenCalled();
});
it('rebinding does not add another writer or overwrite canonical values on failure', async () => {
    const f = fixture(), binding = f.bind(); await binding.reload(); expect(f.bind()).toBe(binding); expect(f.create).toHaveBeenCalledOnce();
    f.owner.set.mockRejectedValue(new Error('conflict')); const preset = f.nodes.get('#rpg_tracker_completion_preset'); preset.value = 'Careful'; preset.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(preset.value).toBe(''); expect(f.notify).not.toHaveBeenCalled();
});
it.each(['choice', 'apply-all'])('a %s repaint fault still consumes the acknowledgement and reports one saved-view error', async kind => {
    const f = fixture(); let broken = false, finish;
    f.options.read = () => { if (broken) throw new Error('paint failed'); return f.values; };
    const binding = f.bind(); await binding.reload();
    const response = kind === 'choice' ? {} : { sourceLabel: 'State Tracker', appliedCount: 9 };
    const operation = () => { broken = true; return new Promise(resolve => { finish = () => { broken = false; resolve(response); }; }); };
    if (kind === 'choice') {
        f.owner.set.mockImplementation(operation); const preset = f.nodes.get('#rpg_tracker_completion_preset'); preset.value = 'Careful'; preset.dispatchEvent(new Event('change'));
    } else { f.owner.applyAll.mockImplementation(operation); f.nodes.get('#rpg_connection_apply_all_btn').dispatchEvent(new Event('click')); }
    expect(f.report).not.toHaveBeenCalled(); finish();
    await vi.waitFor(() => expect(f.report).toHaveBeenCalledWith(expect.objectContaining({ message: 'paint failed' }), true));
    expect(f.report).toHaveBeenCalledOnce(); expect(f.notify).not.toHaveBeenCalled();
});
