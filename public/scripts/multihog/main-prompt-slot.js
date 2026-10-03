// Ephemeral derived UI slot. Never writes native settings or browser storage.
let resolver = () => null;
let slot = null;
let manualResolver = () => '';
const listeners = new Set();

export function getManagedMainSlot() { return slot; }
export function getMainPromptText() { return slot?.content ?? String(manualResolver() || ''); }
export function registerManualMainResolver(next) { manualResolver = next; }

export function registerManagedMainResolver(next) {
    resolver = next;
    notifyManagedMainChanged();
}

export function onManagedMainChanged(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function notifyManagedMainChanged() {
    try { slot = resolver(); }
    catch (error) {
        // A UI derivation failure cannot turn an acknowledged database save
        // into a failed write or restore old native Main as a fallback.
        slot = { content: '', readOnly: true, error: 'Managed Main preview is unavailable. Check the System Prompt Control Room.' };
        console.error('[Multihog] Managed Main derivation failed:', error);
    }
    for (const listener of listeners) {
        try { listener(); } catch (error) { console.error('[Multihog] Main preview refresh failed:', error); }
    }
}
