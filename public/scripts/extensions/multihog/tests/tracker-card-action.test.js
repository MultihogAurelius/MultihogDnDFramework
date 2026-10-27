import { expect, it, vi } from 'vitest';
import { createTrackerCardAction } from '../../../multihog/onboarding-persona.js';
function fixture() {
    const session = { chatId: 'original', assertCurrent: vi.fn() }, read = vi.fn(() => ({ onboardingPersonaWords: 'other', onboardingPersonaWordsCustom: '500' }));
    const memo = vi.fn(() => '[CHARACTER] Sera: 10/10 HP [/CHARACTER]');
    const feature = { extractCharNameFromMemo: vi.fn(() => 'Sera'), generatePersonaBio: vi.fn(async () => 'Player card'), showPersonaConfirmOverlay: vi.fn() }, load = vi.fn(async () => feature);
    return { session, read, memo, feature, load, action: createTrackerCardAction({ capture: () => session, read, memo, load }) };
}
it('PC-card generation snapshots only the original memo and card-length preferences', async () => {
    const f = fixture(); await f.action(); expect(f.memo).toHaveBeenCalledWith('original');
    expect(f.read).toHaveBeenCalledWith(['onboardingPersonaWords', 'onboardingPersonaWordsCustom']);
    expect(f.feature.generatePersonaBio).toHaveBeenCalledWith('Sera', 500, expect.any(String), { chatLookback: 3, preferCharacterBlock: true });
    expect(f.feature.showPersonaConfirmOverlay).toHaveBeenCalledOnce();
});
it.each(['load', 'generatePersonaBio'])('navigation during %s cannot open card review in another campaign', async stage => {
    const f = fixture(); const change = () => { f.session.assertCurrent.mockImplementation(() => { throw new Error('navigated'); }); };
    if (stage === 'load') f.load.mockImplementation(async () => { change(); return f.feature; });
    else f.feature.generatePersonaBio.mockImplementation(async () => { change(); return 'Player card'; });
    await expect(f.action()).rejects.toThrow('navigated'); expect(f.feature.showPersonaConfirmOverlay).not.toHaveBeenCalled();
});
it('missing sheets and empty or failed results cannot claim a card was created', async () => {
    const f = fixture(); f.memo.mockReturnValue(''); await expect(f.action()).rejects.toThrow('No [CHARACTER]'); expect(f.load).not.toHaveBeenCalled();
    f.memo.mockReturnValue('[CHARACTER] Sheet [/CHARACTER]'); f.feature.generatePersonaBio.mockResolvedValue(null);
    await expect(f.action()).rejects.toThrow('generation failed'); expect(f.feature.showPersonaConfirmOverlay).not.toHaveBeenCalled();
});
