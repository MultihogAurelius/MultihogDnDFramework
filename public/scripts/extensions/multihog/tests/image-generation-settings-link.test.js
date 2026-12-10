import { afterEach, expect, it, vi } from 'vitest';
import { openImageGenerationSettings } from '../../../multihog/image-generation-settings-link.js';

afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('opens the Image Generation shortcut with drawers already open: %s', async alreadyOpen => {
    const calls = [];
    const opener = {};
    const header = {
        querySelector: () => !alreadyOpen,
        click: () => calls.push('expand'),
        scrollIntoView: options => calls.push(options),
    };
    const accordion = { querySelector: () => header };
    const drawer = { classList: { contains: () => alreadyOpen }, querySelector: () => accordion };
    const root = { getElementById: () => drawer, querySelector: () => opener };
    vi.stubGlobal('$', () => ({ children: () => ({ promise: async () => { calls.push('expanded'); } }) }));

    await openImageGenerationSettings({
        root,
        closeOverlay: () => calls.push('close'),
        async openDrawer() { expect(this).toBe(opener); calls.push('open'); },
    });

    expect(calls).toEqual(['close', ...(alreadyOpen ? [] : ['open', 'expand', 'expanded']), { behavior: 'smooth', block: 'start' }]);
});

it('keeps the settings overlay open when the extension settings are unavailable', async () => {
    const closeOverlay = vi.fn();
    const root = { getElementById: () => null, querySelector: () => null };
    await expect(openImageGenerationSettings({ root, closeOverlay })).rejects.toThrow('settings are unavailable');
    expect(closeOverlay).not.toHaveBeenCalled();
});
