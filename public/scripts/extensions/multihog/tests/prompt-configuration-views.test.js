import { expect, it, vi } from 'vitest';
import { registerPromptConfigurationView, refreshPromptConfigurationViews } from '../../../multihog/prompt-configuration-views.js';
it('refreshes owning prompt views explicitly after adoption without duplicate lifecycle delivery', () => {
    const root = {}, tracker = vi.fn(), lore = vi.fn();
    registerPromptConfigurationView(root, 'tracker', tracker); registerPromptConfigurationView(root, 'lore', lore);
    refreshPromptConfigurationViews(root); expect(tracker).toHaveBeenCalledOnce(); expect(lore).toHaveBeenCalledOnce();
});
it('replaces remounted owners and prevents an old disposer removing a new renderer', () => {
    const root = {}, old = vi.fn(), current = vi.fn();
    const disposeOld = registerPromptConfigurationView(root, 'editor', old), disposeCurrent = registerPromptConfigurationView(root, 'editor', current);
    disposeOld(); refreshPromptConfigurationViews(root); expect(old).not.toHaveBeenCalled(); expect(current).toHaveBeenCalledOnce();
    disposeCurrent(); refreshPromptConfigurationViews(root); expect(current).toHaveBeenCalledOnce();
});
it('isolates documents and permits owners to register during rendering', () => {
    const a = {}, b = {}, next = vi.fn(); registerPromptConfigurationView(a, 'view', () => registerPromptConfigurationView(a, 'next', next));
    refreshPromptConfigurationViews(a); expect(next).not.toHaveBeenCalled(); refreshPromptConfigurationViews(b); expect(next).not.toHaveBeenCalled();
    refreshPromptConfigurationViews(a); expect(next).toHaveBeenCalledOnce();
});
