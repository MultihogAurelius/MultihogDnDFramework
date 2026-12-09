import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../character-creator.js', () => ({ generatePersonaBio: vi.fn(), showPersonaConfirmOverlay: vi.fn(), extractCharNameFromMemo: vi.fn() }));
vi.mock('../../../multihog/character-setup-client.js', () => ({ runCharacterSetupInstruction: vi.fn(), captureCharacterSetupSession: vi.fn() }));
import { createOnboardingPersonaActions } from '../../../multihog/onboarding-persona.js';
function fixture() {
    const session = { chatId: 'original', assertCurrent: vi.fn() }, root = { querySelector: () => null };
    let preferences = { onboardingCreatePersona: true, onboardingPersonaWords: '150' };
    const read = vi.fn(() => structuredClone(preferences)), memo = vi.fn(() => '[CHARACTER] Sera [/CHARACTER]'), save = vi.fn(async () => {});
    const nameFromMemo = vi.fn(() => 'Sera'), biography = vi.fn(async () => 'A card'), show = vi.fn(), tracker = vi.fn(async () => {}), flush = vi.fn(async () => {});
    const actions = createOnboardingPersonaActions({ read, memo, save, nameFromMemo, biography, show, tracker, flush });
    return { session, root, read, memo, save, biography, show, tracker, flush, actions, setPreferences(values) { preferences = values; } };
}
it('saves only present Player Card preference fields and waits for acknowledgement', async () => {
    const f = fixture(); let finish;
    f.root.querySelector = selector => ({ '#rt-onboarding-player-card-cb': { checked: true }, '#rt-onboarding-persona-words': { value: '300' } })[selector];
    f.save.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    let done = false; const pending = f.actions.savePreferences(f.root).then(() => { done = true; });
    expect(f.save).toHaveBeenCalledWith(f.root, { onboardingCreatePersona: true, onboardingPersonaWords: '300' }); expect(done).toBe(false);
    finish(); await pending; expect(done).toBe(true);
});
it('uses original memo identity before opening a card review', async () => {
    const f = fixture(); await f.actions.run(f.root, 'Create', 'Hints', { session: f.session, connectionSettings: { profile: 'chosen' } });
    expect(f.tracker).toHaveBeenCalledWith('Create', { session: f.session, connectionSettings: { profile: 'chosen' }, systemPromptMode: 'modules_only' });
    expect(f.memo).toHaveBeenCalledWith('original');
    expect(f.biography).toHaveBeenCalledWith('Sera', 150, 'Hints'); expect(f.show).toHaveBeenCalledWith('A card', 'Sera', 150, 'Hints');
});
it('failed Tracker or settings acknowledgement cannot start Player Card work', async () => {
    const f = fixture(); f.tracker.mockRejectedValue(new Error('Tracker not committed'));
    await expect(f.actions.run(f.root, 'Create', '', { session: f.session })).rejects.toThrow('Tracker not committed');
    expect(f.biography).not.toHaveBeenCalled();
    f.root.querySelector = () => ({ checked: true, value: '150' }); f.save.mockRejectedValue(new Error('Settings conflict')); f.tracker.mockClear();
    await expect(f.actions.run(f.root, 'Create', '', { session: f.session })).rejects.toThrow('Settings conflict'); expect(f.tracker).not.toHaveBeenCalled();
});
it.each(['flush', 'tracker', 'biography'])('navigation after %s stops the remaining onboarding stages', async step => {
    const f = fixture(); f[step].mockImplementation(async () => { f.session.assertCurrent.mockImplementation(() => { throw new Error('Detached'); }); return 'A card'; });
    await expect(f.actions.run(f.root, 'Create', '', { session: f.session })).rejects.toThrow('Detached'); expect(f.show).not.toHaveBeenCalled();
});
it('captures optional follow-up choices before Tracker awaits instead of reading a later UI edit', async () => {
    const f = fixture(); f.tracker.mockImplementation(async () => { f.setPreferences({ onboardingCreatePersona: false }); });
    await f.actions.run(f.root, 'Create', '', { session: f.session });
    expect(f.biography).toHaveBeenCalledWith('Sera', 150, '');
});
it('disabled optional work does nothing; empty biographies cannot claim a card review', async () => {
    const f = fixture(); f.setPreferences({ onboardingCreatePersona: false });
    await f.actions.finish('', { session: f.session }); expect(f.memo).not.toHaveBeenCalled();
    f.setPreferences({ onboardingCreatePersona: true });
    f.biography.mockResolvedValue(null); await expect(f.actions.finish('', { session: f.session })).rejects.toThrow('Player Card generation failed'); expect(f.show).not.toHaveBeenCalled();
});
it('archetype buttons import the campaign-bound controller instead of runtime generation/persona callbacks', () => {
    const source = readFileSync(new URL('../src/ui/panel/card-events.js', import.meta.url), 'utf8');
    const block = source.slice(source.indexOf("el.querySelectorAll('.rt-random-char-btn').forEach(btn"), source.indexOf("el.querySelectorAll('[data-recolor-id]')"));
    expect(block).toContain('await runOnboardingCharacter('); expect(block).not.toMatch(/getSettings\(|sendDirectPrompt\(|saveGlobalFields\(/);
    const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(index).not.toContain('maybeCreateOnboardingPersona'); expect(index).not.toContain('syncOnboardingPersonaPrefsFromDom');
});
