import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createOnboardingPreferences } from '../../../multihog/onboarding-preferences.js';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';
import { CREATOR_FORM_FIELDS, validCreatorFormValue } from '../../../multihog/character-creator-contract.js';
afterEach(() => vi.useRealTimers());
class Control extends EventTarget { value = ''; checked = false; disabled = false; style = {}; }
function fixture() {
    vi.useFakeTimers(); const fence = new AbortController(), drains = new Set(), report = vi.fn(); let revision = 4, sequence = 0;
    const value = { onboardingGenre: 'fantasy', onboardingLevel: 1, onboardingGearTier: 'auto', onboardingUseCombatScalingGuide: true,
        onboardingCustomInstructions: '', onboardingCreatePersona: false, onboardingCreateSillyTavernPersona: true, onboardingPersonaWords: '150', onboardingPersonaWordsCustom: '' };
    const read = vi.fn(() => ({ component: 'global-config', scopeId: 'current', revision, value: structuredClone(value) }));
    const write = vi.fn(async changes => { Object.assign(value, changes); revision++; return read(); });
    const create = vi.fn(options => createOwnedPreferenceEditor('global-config', { label: 'Onboarding', fields: { 'global-config': CREATOR_FORM_FIELDS }, valid: validCreatorFormValue }, {
        ...options, identity: () => ({ state: 'loaded', chatId: 'original' }), signal: () => fence.signal, read, global: write,
        mutationId: () => `preferences-${++sequence}`, register: drain => { drains.add(drain); return () => drains.delete(drain); },
    }));
    const service = createOnboardingPreferences({ read: () => structuredClone(value), signal: () => fence.signal, createEditor: create, report });
    const view = () => {
        const text = new Control(), level = new Control(), genre = new Control(), gear = new Control(), words = new Control();
        const fantasy = { style: {} }, scifi = { style: {} }, changed = vi.fn();
        const nodes = { '#rt-onboarding-custom-instructions': text, '#rt-starting-level': level, '#rt-onboarding-genre': genre, '#rt-cr-gear-tier': gear, '#rt-onboarding-persona-words-custom': words };
        const root = { isConnected: true, querySelectorAll: selector => nodes[selector] ? [nodes[selector]] : [], querySelector: selector => nodes[selector] || ({ '.rt-fantasy-buttons': fantasy, '.rt-scifi-buttons': scifi })[selector] };
        return { root, nodes, text, level, genre, gear, words, fantasy, scifi, changed, binding: service.bind(root, { onGenreChanged: changed }) };
    };
    return { value, write, create, service, view, fence, drains, report };
}
it('coalesces instruction typing for 600 ms and shares one owning editor across views', async () => {
    const f = fixture(), first = f.view(), second = f.view();
    first.text.value = 'One'; first.text.dispatchEvent(new Event('input'));
    first.text.value = 'Two'; first.text.dispatchEvent(new Event('input'));
    f.service.refresh(); expect(first.text.value).toBe('Two'); expect(f.write).not.toHaveBeenCalled(); expect(f.drains.size).toBe(1);
    await vi.advanceTimersByTimeAsync(599); expect(f.write).not.toHaveBeenCalled(); await vi.advanceTimersByTimeAsync(1);
    expect(f.write).toHaveBeenCalledWith({ onboardingCustomInstructions: 'Two' }, { expectedRevision: 4, mutationId: 'preferences-1' });
    expect(second.text.value).toBe('Two'); expect(f.create).toHaveBeenCalledOnce(); expect(f.drains.size).toBe(0);
});
it('selects publish genre-dependent UI only after acknowledgement and synchronize duplicate controls', async () => {
    const f = fixture(), first = f.view(), second = f.view(), implementation = f.write.getMockImplementation(); let finish;
    f.write.mockImplementation((...args) => new Promise(resolve => { finish = () => resolve(implementation(...args)); }));
    first.genre.value = 'scifi'; first.genre.dispatchEvent(new Event('change'));
    expect(first.scifi.style.display).toBe('none'); expect(first.changed).not.toHaveBeenCalled(); finish(); await first.binding.flush();
    expect(first.scifi.style.display).toBe('flex'); expect(first.fantasy.style.display).toBe('none'); expect(second.genre.value).toBe('scifi'); expect(first.changed).toHaveBeenCalledOnce();
});
it('a registered drain commits pending typing before generation and retains exact failed retry envelopes', async () => {
    const f = fixture(), view = f.view(); f.write.mockRejectedValueOnce(new Error('lost acknowledgement'));
    view.text.value = 'Captured'; view.text.dispatchEvent(new Event('input'));
    await expect([...f.drains][0]()).rejects.toThrow('lost acknowledgement'); expect(f.report).toHaveBeenCalledOnce();
    await view.binding.flush(); expect(f.write.mock.calls[1]).toEqual(f.write.mock.calls[0]); expect(f.value.onboardingCustomInstructions).toBe('Captured');
});
it('navigation cancels uncommitted typing without writing it or reporting an unrelated save failure', async () => {
    const f = fixture(), view = f.view(); view.text.value = 'Pending'; view.text.dispatchEvent(new Event('input')); f.fence.abort();
    await vi.advanceTimersByTimeAsync(1000); expect(f.write).not.toHaveBeenCalled(); expect(f.report).not.toHaveBeenCalled(); expect(f.drains.size).toBe(0);
});
it('replaced DOM nodes rebind cleanly and invalid values cannot enter the owning queue', async () => {
    const f = fixture(), view = f.view(); expect(f.service.bind(view.root)).toBe(view.binding);
    view.level.value = 'bogus'; view.level.dispatchEvent(new Event('change')); await vi.advanceTimersByTimeAsync(0);
    expect(f.report).toHaveBeenCalledOnce(); expect(f.write).not.toHaveBeenCalled();
    const replacement = new Control(); view.nodes['#rt-starting-level'] = replacement;
    const next = f.service.bind(view.root); expect(next).not.toBe(view.binding);
    view.level.value = 'none'; view.level.dispatchEvent(new Event('change')); expect(f.write).not.toHaveBeenCalled();
    replacement.value = 'none'; replacement.dispatchEvent(new Event('change')); await next.flush();
    expect(f.value.onboardingLevel).toBe('none'); next.dispose();
    view.gear.value = 'heroic'; view.gear.dispatchEvent(new Event('change')); expect(f.write).toHaveBeenCalledOnce();
});
it('the old onboarding preference mutation and synchronization bridge are absent', () => {
    const source = readFileSync(new URL('../src/ui/panel/card-events.js', import.meta.url), 'utf8');
    const block = source.slice(source.indexOf('// Genre tab toggle'), source.indexOf('bindCalendarConfiguration(el)'));
    expect(block).toContain('bindOnboardingPreferences(el'); expect(block).not.toMatch(/getSettings\(|persistOnboardingPreference|syncOnboardingUI/);
    expect(validCreatorFormValue('onboardingCustomInstructions', 'x'.repeat(64 * 1024))).toBe(true);
    expect(validCreatorFormValue('onboardingCustomInstructions', 'x'.repeat(64 * 1024 + 1))).toBe(false);
});
