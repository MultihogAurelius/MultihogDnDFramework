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
    slot = resolver();
    for (const listener of listeners) {
        try { listener(); } catch (error) { console.error('[Multihog] Main preview refresh failed:', error); }
    }
}
