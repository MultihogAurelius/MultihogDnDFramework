/**
 * Committed notifications only. The cursor is ephemeral; SQLite bootstrap is
 * the source of truth after a gap/recovery. No event replays a mutation.
 * Consumers run serially and acknowledge a page only after adoption succeeds.
 */
export function createLifecycleFeed({ readPage, onEvents, onReset, onError = () => {},
    cursor = 0, schedule = setTimeout, unschedule = clearTimeout, interval = 1_000 }) {
    let after = cursor;
    let timer;
    let inFlight;
    let stopped = true;
    let failures = 0;
    let controller;

    async function poll() {
        if (inFlight) return inFlight;
        controller = new AbortController();
        inFlight = (async () => {
            const page = await readPage(after, controller.signal);
            if (stopped) return;
            if (!Number.isSafeInteger(page.cursor) || !Number.isSafeInteger(page.head)
                || !Array.isArray(page.events) || typeof page.resetRequired !== 'boolean') {
                throw new Error('Invalid committed lifecycle feed. Restart the server and reload.');
            }
            if (page.resetRequired) {
                const next = await onReset();
                if (!Number.isSafeInteger(next) || next < 0) throw new Error('Invalid bootstrap event cursor.');
                after = next;
            } else {
                let previous = after;
                for (const event of page.events) {
                    if (!Number.isSafeInteger(event.sequence) || event.sequence <= previous || event.sequence > page.cursor) {
                        throw new Error('Out-of-order committed lifecycle page.');
                    }
                    previous = event.sequence;
                }
                if (page.cursor < previous || page.cursor > page.head) throw new Error('Invalid lifecycle page cursor.');
                await onEvents(page.events);
                after = page.cursor;
            }
            failures = 0;
            return page.hasMore === true;
        })().catch(error => {
            if (stopped) return;
            failures++;
            // An overlapping edit requires reload, never a retry with a newer revision.
            if (error.code === 'REVISION_CONFLICT') stopped = true;
            if (failures === 1) onError(error);
        }).finally(() => {
            inFlight = null;
            controller = null;
        });
        return inFlight;
    }

    async function tick() {
        const more = await poll();
        if (!stopped) timer = schedule(tick, more ? 0 : Math.min(30_000, interval * (2 ** Math.min(failures, 5))));
    }

    return {
        start() { if (!stopped) return; stopped = false; timer = schedule(tick, 0); },
        stop() { stopped = true; unschedule(timer); controller?.abort(); },
        poll,
        get cursor() { return after; },
    };
}

/** Scope one notification batch to a detached, immutable active-chat identity. */
export function summarizeLifecycleBatch(events, chatId) {
    const relevant = events.filter(event => event.chatId === chatId
        || event.type === 'global:changed'
        || (event.type === 'lore:changed' && !event.chatId && !event.payload?.scopeId));
    return {
        events: relevant,
        refresh: relevant.some(event => ['campaign:changed', 'global:changed', 'lore:changed',
            'message:variant-selected', 'chat:committed'].includes(event.type)),
        loreChanged: relevant.some(event => event.type === 'lore:changed' || event.type === 'message:variant-selected'),
    };
}
