import { beforeEach, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ read: vi.fn(), renderer: vi.fn(), evolution: vi.fn(), style: vi.fn(), key: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read }));
vi.mock('../../../multihog/narrator-options.js', () => ({ bindNativeNarratorOptions: services.renderer }));
vi.mock('../src/ui/panel/panel-background-controls.js', () => ({ refreshPanelBackgroundControls: services.renderer }));
vi.mock('../../../multihog/native-agent-configuration.js', () => ({ refreshNativeAgentConfiguration: services.renderer }));
vi.mock('../portraits.js', () => ({ hasPollinationsKey: services.key }));
vi.mock('../../../multihog/connection-controls.js', () => ({ refreshConnectionControls: services.renderer }));
vi.mock('../../../multihog/evolution-site-controls.js', () => ({ applyMapEvolutionTickSettingsToUi: services.evolution }));
vi.mock('../../../multihog/map-theme-controls.js', () => ({ refreshMapThemeControls: services.renderer }));
vi.mock('../../../multihog/runtime-status.js', () => ({ renderRuntimeStatus: services.renderer }));
vi.mock('../../../multihog/skeleton-source-controls.js', () => ({ refreshSkeletonSourceControls: services.renderer }));
vi.mock('../../../multihog/schedule-status.js', () => ({ renderWorldScheduleStatus: services.renderer, renderEvolutionScheduleStatus: services.renderer }));
vi.mock('../../../multihog/prompt-configuration-views.js', () => ({ refreshPromptConfigurationViews: services.renderer }));
vi.mock('../../../multihog/cyoa-style.js', () => ({ updateCyoaStyle: services.style }));
import { refreshSettingsView } from '../../../multihog/settings-view.js';

beforeEach(() => {
    vi.clearAllMocks(); services.key.mockReturnValue(true);
    services.read.mockReturnValue({ value: { animateAllCustomBarChanges: true, experimentalNpcImport: false } });
});
it('does not read state or refresh features before the settings mount exists', () => {
    expect(refreshSettingsView({ getElementById: () => null })).toBe(false);
    expect(services.read).not.toHaveBeenCalled(); expect(services.renderer).not.toHaveBeenCalled();
});
it('refreshes actual feature owners and only its two declared configuration fields', () => {
    const nodes = new Map(['rt-settings-overlay', 'rpg_tracker_pollinations_key', 'rpg_tracker_animate_all_custom_bars', 'rpg_tracker_npc_card_import']
        .map(id => [id, { value: 'stale', checked: true }]));
    const root = { getElementById: id => nodes.get(id) };
    expect(refreshSettingsView(root)).toBe(true);
    expect(services.read).toHaveBeenCalledExactlyOnceWith('global-config', { fields: ['animateAllCustomBarChanges', 'experimentalNpcImport'] });
    expect(nodes.get('rpg_tracker_animate_all_custom_bars').checked).toBe(true);
    expect(nodes.get('rpg_tracker_npc_card_import').checked).toBe(false);
    expect(nodes.get('rpg_tracker_pollinations_key')).toMatchObject({ value: '', placeholder: 'Stored securely' });
    expect(services.renderer.mock.calls.every(([target]) => target === root)).toBe(true);
    expect(services.evolution).toHaveBeenCalledOnce(); expect(services.style).toHaveBeenCalledOnce();
});
it('never requires or renders secret material when only credential presence is available', () => {
    services.key.mockReturnValue(false);
    const input = { value: 'never retain credentials' }, root = { getElementById: id => id === 'rt-settings-overlay' ? {} : id === 'rpg_tracker_pollinations_key' ? input : null };
    refreshSettingsView(root);
    expect(input).toEqual({ value: '', placeholder: 'sk_… or pk_…' });
});
