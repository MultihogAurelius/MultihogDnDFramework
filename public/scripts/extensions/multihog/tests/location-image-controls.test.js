import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { LOCATION_IMAGE_CONTROL_FIELDS, syncLocationImageControls } from '../../../multihog/location-image-controls.js';
import { CHAT_LOAD_FIELDS } from '../../../multihog/chat-load-state.js';
import { IMAGE_PREFERENCE_FIELDS } from '../../../multihog/image-preferences-contract.js';

let nodes, scene;
beforeEach(() => {
    nodes = new Map(); scene = vi.fn();
    const node = id => {
        if (!nodes.has(id)) nodes.set(id, { style: {}, classList: { toggle: vi.fn() } });
        return nodes.get(id);
    };
    vi.stubGlobal('document', { getElementById: node });
    vi.stubGlobal('$', selector => ({ prop(key, value) { node(selector.slice(1))[key] = value; return this; },
        val(value) { node(selector.slice(1)).value = value; return this; } }));
});
afterEach(() => vi.unstubAllGlobals());
it('accepts the exact sparse frozen startup snapshot without adding or changing preferences', () => {
    const settings = Object.freeze({ portraitAutoGenerateSceneView: false, locationImages: false });
    expect(() => syncLocationImageControls(settings, { syncSceneUi: scene })).not.toThrow();
    expect(settings).toEqual({ portraitAutoGenerateSceneView: false, locationImages: false });
    expect(nodes.get('rpg_tracker_location_images').checked).toBe(false);
    expect(nodes.get('rpg_portrait_location_include_present_npcs').checked).toBe(false);
    expect(scene).toHaveBeenCalledTimes(1);
});
it('derives mutually exclusive Real-Time controls without normalizing a frozen document', () => {
    const settings = Object.freeze({ portraitAutoGenerateSceneView: true, portraitAutoGenerateLocations: true, locationImages: false,
        portraitRealtimeTriggerMode: 'every_n_outputs', portraitRealtimeEveryNOutputs: 3 });
    syncLocationImageControls(settings);
    expect(settings.locationImages).toBe(false); expect(settings.portraitAutoGenerateLocations).toBe(true);
    expect(settings).not.toHaveProperty('portraitRegenerateVisitedLocations');
    expect(nodes.get('rpg_tracker_location_images').checked).toBe(true);
    expect(nodes.get('rpg_tracker_portrait_auto_locations').checked).toBe(false);
    expect(nodes.get('rpg_tracker_portrait_auto_locations').disabled).toBe(true);
    expect(nodes.get('rpg_loc_realtime_every_n_wrap').style.display).toBe('flex');
    expect(nodes.get('rpg_loc_realtime_active_note').textContent).toContain('every 3 chat outputs');
});
it('retains Lorebook Locations control behavior without saving inferred preferences', () => {
    const settings = Object.freeze({ portraitAutoGenerateSceneView: false, portraitAutoGenerateLocations: true, locationImages: false });
    syncLocationImageControls(settings);
    expect(nodes.get('rpg_tracker_location_images').checked).toBe(true);
    expect(nodes.get('rpg_tracker_portrait_auto_locations').checked).toBe(true);
    expect(settings.locationImages).toBe(false);
});
it('reads dependent UI inputs through the native owner instead of another navigation projection', () => {
    const source = readFileSync(new URL('../../../multihog/location-image-controls.js', import.meta.url), 'utf8');
    for (const [, field] of source.matchAll(/settings\.([A-Za-z]\w*)/g)) expect(LOCATION_IMAGE_CONTROL_FIELDS).toContain(field);
    for (const field of LOCATION_IMAGE_CONTROL_FIELDS) { expect(IMAGE_PREFERENCE_FIELDS).toContain(field); expect(CHAT_LOAD_FIELDS).not.toContain(field); }
    expect(CHAT_LOAD_FIELDS).not.toContain('npcPortraits');
    expect(source).not.toMatch(/settings\.\w+\s*=(?!=)|getSettings|saveSettings|applyRealTimeModeBundle/);
});
it('keeps a pending number draft and a busy checkbox intact during committed-state rendering', () => {
    syncLocationImageControls({ portraitAutoGenerateSceneView: true, locationImages: true, portraitRealtimeEveryNOutputs: 3 });
    nodes.get('rpg_tracker_portrait_realtime_every_n').value = '17';
    const busy = nodes.get('rpg_tracker_portrait_auto_scene_view');
    syncLocationImageControls({ portraitAutoGenerateSceneView: false, locationImages: true, portraitRealtimeEveryNOutputs: 3 },
        { isPending: key => key === 'portraitRealtimeEveryNOutputs', isBusy: node => node === busy });
    expect(nodes.get('rpg_tracker_portrait_realtime_every_n').value).toBe('17'); expect(busy.disabled).toBe(true);
});
