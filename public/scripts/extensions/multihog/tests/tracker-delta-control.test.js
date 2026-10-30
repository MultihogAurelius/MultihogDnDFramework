import { expect, it, vi } from 'vitest';
import { bindTrackerDeltaClear } from '../../../multihog/tracker-delta-control.js';
import { createOwnedPreferenceEditor } from '../../../multihog/owned-preference-editor.js';

function fixture() {
    const button = new EventTarget(), target = { state: 'loaded', chatId: 'a' }, fence = new AbortController();
    const read = vi.fn(() => ({ component: 'tracker', scopeId: 'a', revision: 4, value: { lastDelta: 'Keep until acknowledged' } }));
    const campaign = vi.fn(async values => ({ component: 'tracker', scopeId: 'a', revision: 5, value: values }));
    const afterSaved = vi.fn(), report = vi.fn(), drains = new Set();
    bindTrackerDeltaClear(button, { afterSaved, report, createEditor: () => createOwnedPreferenceEditor('tracker', {
        label: 'Tracker delta', fields: { tracker: ['lastDelta'] }, valid: (key, value) => key === 'lastDelta' && value === '',
    }, { identity: () => target, signal: () => fence.signal, read, campaign,
        register: drain => { drains.add(drain); return () => drains.delete(drain); }, mutationId: () => 'clear-delta' }) });
    return { button, target, campaign, afterSaved, report, click: () => button.dispatchEvent(new Event('click')) };
}
it('clears only lastDelta after acknowledgement and joins concurrent clicks', async () => {
    const f = fixture(); let finish;
    f.campaign.mockImplementationOnce(values => new Promise(resolve => { finish = () => resolve({ component: 'tracker', scopeId: 'a', revision: 5, value: values }); }));
    f.click(); f.click(); expect(f.button.disabled).toBe(true); expect(f.afterSaved).not.toHaveBeenCalled();
    expect(f.campaign).toHaveBeenCalledExactlyOnceWith({ lastDelta: '' }, { chatId: 'a', component: 'tracker', expectedRevision: 4, mutationId: 'clear-delta' });
    finish(); await vi.waitFor(() => expect(f.afterSaved).toHaveBeenCalledOnce()); expect(f.button.disabled).toBe(false);
});
it('leaves the view intact after a lost acknowledgement and retries the exact mutation', async () => {
    const f = fixture(); f.campaign.mockRejectedValueOnce(new Error('lost acknowledgement'));
    f.click(); await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce()); expect(f.afterSaved).not.toHaveBeenCalled();
    f.click(); await vi.waitFor(() => expect(f.afterSaved).toHaveBeenCalledOnce());
    expect(f.campaign.mock.calls[0]).toEqual(f.campaign.mock.calls[1]);
});
it('captures identity by value so navigation cannot redirect or repaint the old clear', async () => {
    const f = fixture(); let finish;
    f.campaign.mockImplementationOnce(values => new Promise(resolve => { finish = () => resolve({ component: 'tracker', scopeId: 'a', revision: 5, value: values }); }));
    f.click(); f.target.chatId = 'b'; finish(); await vi.waitFor(() => expect(f.report).toHaveBeenCalledOnce());
    expect(f.afterSaved).not.toHaveBeenCalled(); expect(f.campaign.mock.calls[0][1].chatId).toBe('a');
});
