import { promptScheduleTime } from './schedule-time-dialog.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { openEvolutionSiteEditor } from './evolution-site-editor.js';
import { holdScheduleControl, renderEvolutionScheduleStatus } from './schedule-status.js';
import { parseInWorldTime } from '../extensions/multihog/memo-processor.js';

const bindings = new WeakMap();
/** Captured scoped intent; an uncertain acknowledgement retries the original envelope. */
export function bindEvolutionNextDueControl(button, { identity = getChatIdentity, signal = getChatViewSignal,
    flush = flushStateSaves, open = openEvolutionSiteEditor, parse = parseInWorldTime,
    prompt = promptScheduleTime, render = renderEvolutionScheduleStatus,
    notify = () => globalThis.toastr?.success('Evolution next-tick override saved; Last Evolved is unchanged.', 'Map Evolution'),
    report = error => globalThis.toastr?.error(error.message, 'Evolution schedule was not changed'),
} = {}) {
    if (!button) return null;
    if (bindings.has(button)) return bindings.get(button);
    let owner;
    const click = async () => {
        if (button.disabled) return;
        const target = identity(), fence = signal();
        const current = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
        if (target.state !== 'loaded' || !target.chatId) { report(new Error('Load a campaign before changing its Evolution schedule.')); return; }
        const release = holdScheduleControl(button, fence);
        try {
            if (!owner?.editor.isCurrent() || !owner.editor.pending) {
                await flush(); if (!current()) return;
                const editor = await open(); if (!current() || !editor.isCurrent()) return;
                const input = await prompt('Enter the in-world time for the NEXT Evolution interval tick for eligible mapped sites.\nUse Day N, HH:MM or a calendar date/time. Leave blank to clear overrides without changing Last Evolved.');
                if (input === null || !current()) return;
                const minutes = input.trim() ? parse(input.trim()) : -1;
                if (!Number.isSafeInteger(minutes) || minutes < -1 || (input.trim() && minutes < 0)) throw new Error('Enter a valid in-world time, or leave blank to clear.');
                owner = { editor, minutes };
            }
            const result = await owner.editor.nextTick(owner.minutes);
            if (current() && owner.editor.isCurrent() && result?.ok) { render(); notify(); }
        } catch (error) { if (current()) report(error); }
        finally { release(); }
    };
    button.addEventListener('click', click);
    const record = { dispose() { button.removeEventListener('click', click); bindings.delete(button); } };
    bindings.set(button, record); return record;
}
