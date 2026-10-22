/** Core registers the sole native settings writer. No snapshot or recovery authority. */
let flushWriter = null;

export function registerNativeSettingsFlusher(flush) {
    if (typeof flush !== 'function') throw new TypeError('A native settings flusher is required.');
    flushWriter = flush;
    return () => { if (flushWriter === flush) flushWriter = null; };
}

export async function flushNativeSettingsSource() {
    if (!flushWriter) throw Object.assign(new Error('Native settings are not ready for generation.'), { code: 'NATIVE_SETTINGS_NOT_READY' });
    const revision = await flushWriter();
    if (!Number.isSafeInteger(revision) || revision < 1) {
        throw Object.assign(new Error('Native settings have no acknowledged revision.'), { code: 'NATIVE_SETTINGS_NOT_READY' });
    }
    return revision;
}

/** Debounce UI saves, but explicitly drain both scheduled and immediate writes before generation. */
export function createNativeSettingsSaveScheduler({ save, getQueue, isReady, delay = 600, onError = console.error }) {
    let pending = false, timer = null, draining = null, failure = null;
    const clearTimer = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    const flush = async () => {
        if (failure) throw failure;
        if (!isReady()) throw Object.assign(new Error('Native settings must finish loading before generation.'), { code: 'NATIVE_SETTINGS_NOT_READY' });
        if (draining) return draining;
        draining = (async () => {
            do {
                clearTimer();
                if (pending) { pending = false; await save(); }
                const queue = getQueue();
                await queue.flush();
                if (queue.pending || !isReady()) {
                    throw Object.assign(new Error('Native settings still have unacknowledged changes. Reload before generating.'), { code: 'NATIVE_SETTINGS_UNACKNOWLEDGED' });
                }
            } while (pending);
            return getQueue().revision;
        })().catch(error => { failure = error; throw error; }).finally(() => { draining = null; });
        return draining;
    };
    return {
        schedule() {
            if (failure) { onError(failure); return; }
            pending = true; clearTimer();
            timer = setTimeout(() => { timer = null; void flush().catch(onError); }, delay);
        },
        flush,
    };
}
