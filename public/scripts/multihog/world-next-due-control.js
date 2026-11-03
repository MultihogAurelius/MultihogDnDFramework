import { promptScheduleTime } from './schedule-time-dialog.js';
import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { readStateComponent, flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { worldScheduleStatus, renderWorldScheduleStatus, holdScheduleControl } from './schedule-status.js';
import { parseInWorldTime } from '../extensions/multihog/memo-processor.js';
import { formatInWorldTime } from './time-format.js';

const field = 'worldProgressionNextDueAtMinutes';
const schema = { label: 'World next-due', fields: { scheduler: [field] }, valid: (key, value) => key === field && Number.isSafeInteger(value) && value >= -1 };
const bindings = new WeakMap();

/** An override edits a future trigger only. The factual report watermark is never backdated. */
export function bindWorldNextDueControl(button, { identity = getChatIdentity, signal = getChatViewSignal,
    read = readStateComponent, flush = flushStateSaves, createEditor = options => createOwnedPreferenceEditor('scheduler', schema, options),
    prompt = promptScheduleTime, parse = parseInWorldTime,
    render = renderWorldScheduleStatus,
    notify = message => globalThis.toastr?.success(message, 'World Progression'),
    report = error => globalThis.toastr?.error(error.message, 'World schedule was not changed'),
} = {}) {
    if (!button) return null;
    if (bindings.has(button)) return bindings.get(button);
    let owner;
    const reported = new WeakSet();
    const fail = error => { if (error && typeof error === 'object') { if (reported.has(error)) return; reported.add(error); } report(error); };
    const onClick = async () => {
        if (button.disabled) return;
        const target = identity(), fence = signal();
        const isCurrent = () => !fence.aborted && identity().state === 'loaded' && identity().chatId === target.chatId;
        if (target.state !== 'loaded' || !target.chatId) { fail(new Error('Load a campaign before changing its World schedule.')); return; }
        const release = holdScheduleControl(button, fence);
        try {
            if (owner?.editor.isCurrent() && owner.editor.hasPending(field)) {
                await owner.editor.flush();
            } else {
                await flush(); if (!isCurrent()) return;
                const scheduler = read('scheduler', { chatId: target.chatId, fields: [field, 'worldProgressionLastFiredPeriodLabel', 'use24hTime', 'useDdMmYyFormat'] });
                if (scheduler.scopeId !== target.chatId || !Number.isSafeInteger(scheduler.revision)) throw new Error('The World scheduler is not loaded.');
                const config = read('global-config', { fields: ['worldProgressionIntervalHours'] });
                const tracker = read('tracker', { chatId: target.chatId, fields: ['currentMemo'] });
                if (config.scopeId !== 'current' || tracker.scopeId !== target.chatId) throw new Error('The World schedule inputs are not loaded.');
                const state = { ...scheduler.value, ...config.value, ...tracker.value }, hint = worldScheduleStatus(state).next;
                const input = await prompt('Enter the in-world time for the NEXT World report.\nUse Day N, HH:MM or a calendar date/time. Leave blank to use automatic scheduling without changing Last Generated.', hint === '—' ? '' : hint);
                if (input === null || !isCurrent()) return;
                const minutes = input.trim() ? parse(input.trim()) : -1;
                if (!Number.isSafeInteger(minutes) || minutes < -1 || (input.trim() && minutes < 0)) throw new Error('Enter a valid in-world time, or leave blank to clear the override.');
                const editor = createEditor({ identity, signal: () => fence, read: () => scheduler, onError: fail, onSaved: render });
                owner = { editor, minutes, state };
                await editor.save({ [field]: minutes });
            }
            if (isCurrent() && owner?.editor.isCurrent()) notify(owner.minutes === -1 ? 'World schedule override cleared; Last Generated is unchanged.'
                : `Next World report set to ${formatInWorldTime(owner.minutes, owner.state)}.`);
        } catch (error) { if (isCurrent()) fail(error); }
        finally { release(); }
    };
    button.addEventListener('click', onClick);
    const record = { dispose() { button.removeEventListener('click', onClick); bindings.delete(button); } };
    bindings.set(button, record); return record;
}
