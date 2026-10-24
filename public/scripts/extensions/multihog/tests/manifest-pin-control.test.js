import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createManifestPinAction } from '../src/ui/panel/manifest-pin-control.js';

function fixture() {
    const pin = vi.fn(async () => ({ pinned: true })), isCurrent = vi.fn(() => true);
    const refreshManifest = vi.fn(async () => {}), renderRouter = vi.fn(async () => {}), info = vi.fn(), error = vi.fn(), reportError = vi.fn();
    const toggle = createManifestPinAction({ pin, isCurrent, refreshManifest, renderRouter, info, error, reportError });
    return { toggle, pin, isCurrent, refreshManifest, renderRouter, info, error, reportError, button: { disabled: false },
        item: Object.freeze({ id: 'NPC:1', label: 'Sera', is_pinned: false, is_active: false }) };
}
describe('manifest pin action ownership', () => {
    it('waits for acknowledgement and refresh without modifying the displayed entry draft', async () => {
        const f = fixture(); let finish; f.pin.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.toggle(f.button, f.item);
        expect(f.button.disabled).toBe(true); expect(f.info).not.toHaveBeenCalled(); expect(f.refreshManifest).not.toHaveBeenCalled();
        await f.toggle(f.button, f.item); expect(f.pin).toHaveBeenCalledOnce(); finish({ pinned: true }); await pending;
        expect(f.pin).toHaveBeenCalledWith(f.item, true); expect(f.refreshManifest).toHaveBeenCalledWith('set-pin');
        expect(f.renderRouter).toHaveBeenCalledOnce(); expect(f.info).toHaveBeenCalledWith('Pinned "Sera" — always active');
        expect(f.item).toMatchObject({ is_pinned: false, is_active: false }); expect(f.button.disabled).toBe(false);
    });
    it('reports save failures, restores controls and never reports success', async () => {
        const f = fixture(); f.pin.mockRejectedValue(new Error('Revision conflict'));
        await f.toggle(f.button, f.item);
        expect(f.error).toHaveBeenCalledWith('Revision conflict'); expect(f.info).not.toHaveBeenCalled();
        expect(f.refreshManifest).not.toHaveBeenCalled(); expect(f.button.disabled).toBe(false);
    });
    it('navigation during either acknowledgement or refresh cannot publish a late toast', async () => {
        const f = fixture(); f.pin.mockResolvedValue({ detached: true }); await f.toggle(f.button, f.item);
        expect(f.refreshManifest).not.toHaveBeenCalled(); expect(f.info).not.toHaveBeenCalled();
        const g = fixture(); g.refreshManifest.mockImplementationOnce(async () => { g.isCurrent.mockReturnValue(false); });
        await g.toggle(g.button, g.item); expect(g.renderRouter).not.toHaveBeenCalled(); expect(g.info).not.toHaveBeenCalled();
    });
    it('failed refresh cannot claim success or leave the control locked', async () => {
        const f = fixture(); f.refreshManifest.mockRejectedValue(new Error('Refresh failed'));
        await f.toggle(f.button, f.item); expect(f.error).toHaveBeenCalledWith('Refresh failed');
        expect(f.info).not.toHaveBeenCalled(); expect(f.button.disabled).toBe(false);
    });
    it('an explicitly failed active-lore render is not reported as a successful refresh', async () => {
        const f = fixture(); f.renderRouter.mockResolvedValue({ ok: false, error: new Error('Lore unavailable') });
        await f.toggle(f.button, f.item); expect(f.error).toHaveBeenCalledWith('Lore unavailable');
        expect(f.info).not.toHaveBeenCalled(); expect(f.button.disabled).toBe(false);
    });
});
