import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../../../popup.js', () => ({ callGenericPopup: vi.fn(), POPUP_TYPE: { INPUT: 2 } }));
import { callGenericPopup } from '../../../popup.js';
import { promptScheduleTime } from '../../../multihog/schedule-time-dialog.js';
beforeEach(() => { vi.clearAllMocks();vi.stubGlobal('document', {createElement: () => ({style:{}})}); });
afterEach(() => vi.unstubAllGlobals());
it('uses a native input dialog with literal text and the current schedule hint', async () => {
    callGenericPopup.mockResolvedValue('Day 2, 12:05 PM');
    expect(await promptScheduleTime('Next report\n<keep literal>', 'Day 1, 12:05 PM')).toBe('Day 2, 12:05 PM');
    expect(callGenericPopup).toHaveBeenCalledWith({textContent:'Next report\n<keep literal>',style:{whiteSpace:'pre-line'}},2,'Day 1, 12:05 PM',{okButton:'Apply',cancelButton:'Cancel'});
});
it.each([false, null, undefined])('normalizes native cancellation without clearing a schedule: %s', async value => {
    callGenericPopup.mockResolvedValue(value);expect(await promptScheduleTime('Next report')).toBeNull();
});
it('preserves an intentionally empty input to clear only the override', async () => {
    callGenericPopup.mockResolvedValue('');expect(await promptScheduleTime('Next report')).toBe('');
});
it('both captured controls await the native dialog rather than browser prompt', () => {
    for(const name of ['world-next-due-control','evolution-next-due-control']) {
        const source=readFileSync(new URL('../../../multihog/'+name+'.js',import.meta.url),'utf8');
        expect(source).toContain('prompt = promptScheduleTime');expect(source).toContain('const input = await prompt(');expect(source).not.toContain('globalThis.prompt');
    }
});
