import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createManifestEntryActions } from '../src/ui/panel/manifest-entry-actions.js';

function fixture() {
    const commit = vi.fn(async () => ({})), isCurrent = vi.fn(() => true), success = vi.fn(), error = vi.fn(), reportError = vi.fn();
    const refreshManifest = vi.fn(async () => {}), renderRouter = vi.fn(async () => ({ ok: true }));
    const actions = createManifestEntryActions({ commit, isCurrent, success, error, reportError, refreshManifest, renderRouter });
    return { actions, commit, isCurrent, success, error, refreshManifest, renderRouter, button: { disabled: false }, item: { id: 'NPC:1', label: 'Sera' } };
}
describe('acknowledged manifest entry UI actions', () => {
    it('gates callbacks, refresh and success on acknowledgement while blocking duplicate clicks and local edits', async () => {
        const f = fixture(), control = { disabled: false }, onCommitted = vi.fn(); let finish;
        f.commit.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const pending = f.actions.edit(f.button, f.item, { content: 'Edited' }, { onCommitted, controls: [control] });
        await f.actions.remove(f.button, f.item); expect(f.commit).toHaveBeenCalledOnce();
        expect(control.disabled).toBe(true); expect(onCommitted).not.toHaveBeenCalled(); expect(f.success).not.toHaveBeenCalled();
        finish({}); await pending;
        expect(onCommitted).toHaveBeenCalledOnce(); expect(f.refreshManifest).toHaveBeenCalledOnce(); expect(f.success).toHaveBeenCalledOnce();
        expect(f.button.disabled).toBe(false); expect(control.disabled).toBe(false);
    });
    it('does not claim success after failed writes or failed refreshed views and restores controls', async () => {
        const f = fixture(), control = { disabled: true }, onCommitted = vi.fn();
        f.commit.mockRejectedValueOnce(new Error('Conflict'));
        await f.actions.remove(f.button, f.item, { controls: [control], onCommitted });
        expect(onCommitted).not.toHaveBeenCalled(); expect(f.refreshManifest).not.toHaveBeenCalled(); expect(f.error).toHaveBeenCalledWith('Conflict');
        expect(control.disabled).toBe(true); expect(f.button.disabled).toBe(false);
        f.renderRouter.mockResolvedValueOnce({ ok: false, error: new Error('View failed') });
        await f.actions.remove(f.button, f.item); expect(f.error).toHaveBeenLastCalledWith('View failed'); expect(f.success).not.toHaveBeenCalled();
    });
    it('suppresses callbacks and feedback into detached views', async () => {
        const f = fixture(), onCommitted = vi.fn(); f.isCurrent.mockReturnValue(false);
        await f.actions.remove(f.button, f.item, { onCommitted });
        expect(onCommitted).not.toHaveBeenCalled(); expect(f.refreshManifest).not.toHaveBeenCalled(); expect(f.success).not.toHaveBeenCalled();
    });
});
