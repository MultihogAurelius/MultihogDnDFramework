import { expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../../../popup.js', () => ({ Popup: {} }));
vi.mock('../../../system-messages.js', () => ({ appendCommittedSystemMessage: vi.fn() }));
import { runManualDiceRoll } from '../../../multihog/manual-dice.js';

function fixture() {
    const target = { state: 'loaded', chatId: 'source', revision: 2 }, fence = new AbortController();
    const host = { name1: 'Player', Popup: { show: { input: vi.fn() } }, sendSystemMessage: vi.fn() };
    const roll = vi.fn(() => ({ total: '12', rolls: ['12'], formula: '1d20' }));
    return { target, fence, host, options: { policy: () => ({ diceD100Mode: false }), identity: () => target,
        signal: () => fence.signal, context: () => host, roll, append: host.sendSystemMessage, warn: vi.fn() } };
}
it('captures a default and draws only once before publishing a manual roll', async () => {
    const f = fixture();
    expect(await runManualDiceRoll(undefined, false, f.options)).toMatchObject({ total: '12' });
    expect(f.options.roll).toHaveBeenCalledExactlyOnceWith('1d20', { defaultFormula: '1d20' });
    expect(f.host.sendSystemMessage).toHaveBeenCalledExactlyOnceWith('generic', 'Player rolls a 1d20. The result is: 12 (12)', { isSmallSys: true });
});
it('never rolls or posts into another chat after a custom-formula dialog', async () => {
    for (const change of [f => { f.target.chatId = 'other'; }, f => { f.target.revision++; }, f => { f.fence.abort(); }]) {
        const f = fixture();
        f.host.Popup.show.input.mockImplementation(async () => { change(f); return '2d6'; });
        await expect(runManualDiceRoll('custom', false, f.options)).rejects.toThrow('dice chat changed');
        expect(f.options.roll).not.toHaveBeenCalled(); expect(f.host.sendSystemMessage).not.toHaveBeenCalled();
    }
});
it('does not draw when cancelled and never posts a quiet roll', async () => {
    const f = fixture(); f.host.Popup.show.input.mockResolvedValue(null);
    expect(await runManualDiceRoll('custom', false, f.options)).toEqual({ total: '', rolls: [] });
    expect(f.options.roll).not.toHaveBeenCalled();
    await runManualDiceRoll('1d20', true, f.options);
    expect(f.host.sendSystemMessage).not.toHaveBeenCalled();
});
