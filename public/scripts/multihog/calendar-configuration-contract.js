import { parseInWorldTime } from '../extensions/multihog/memo-processor.js';
import { formatTimeOfDay } from '../extensions/multihog/constants.js';

export const CALENDAR_FIELDS = Object.freeze(['use24hTime', 'useDdMmYyFormat', 'initialDate', 'initialTime']);
export function validCalendarValue(key, value) {
    return CALENDAR_FIELDS.includes(key) && (key.startsWith('use') ? typeof value === 'boolean'
        : typeof value === 'string' && value.length <= 256);
}
export function invalidCalendarConfiguration(value, changed) {
    return changed.some(key => CALENDAR_FIELDS.includes(key) && value[key] !== undefined && !validCalendarValue(key, value[key]))
        ? 'Invalid calendar configuration.' : null;
}
/** Derive only the selected format and its start anchor; prompt text is never a write target. */
export function calendarFormatChange(values, key, enabled) {
    if (!['use24hTime', 'useDdMmYyFormat'].includes(key) || typeof enabled !== 'boolean') throw new TypeError('An explicit calendar format is required.');
    if (key === 'use24hTime') {
        const minutes = parseInWorldTime(values.initialTime || '08:00 AM');
        return { use24hTime: enabled, ...(minutes === null ? {} : { initialTime: formatTimeOfDay(minutes, enabled) }) };
    }
    const date = values.initialDate;
    return { useDdMmYyFormat: enabled, ...(enabled ? (!date || date === 'Day 1' ? { initialDate: '01/01/2026' } : {})
        : (!date || ['01/01/2026', '01/01/26'].includes(date) ? { initialDate: 'Day 1' } : {})) };
}
