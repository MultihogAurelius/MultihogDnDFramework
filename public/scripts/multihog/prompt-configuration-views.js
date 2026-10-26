const roots = new WeakMap();

/** View owners register rendering only, never a settings or persistence authority. */
export function registerPromptConfigurationView(root, key, render) {
    if (!root || typeof key !== 'string' || typeof render !== 'function') throw new TypeError('A document, view key and renderer are required.');
    let views = roots.get(root); if (!views) { views = new Map(); roots.set(root, views); }
    views.set(key, render);
    return () => { if (views.get(key) === render) views.delete(key); };
}

/** Called after canonical adoption; does not depend on a second lifecycle refresh. */
export function refreshPromptConfigurationViews(root) {
    for (const render of [...(roots.get(root)?.values() || [])]) render();
}
