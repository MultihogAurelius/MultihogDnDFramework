import { readWorldPanelState } from './world-panel-state.js';
import { readEvolutionPanelState } from './evolution-panel-state.js';
import { parseInWorldTime, extractCurrentTimeStr } from '../extensions/multihog/memo-processor.js';
import { evolutionIntervalHoursForSettings, summarizeMapEvolutionSchedule } from '../extensions/multihog/map-evolution-lib.js';
import { formatInWorldTime } from './time-format.js';
import { getChatViewSignal } from '../chat-state-client.js';

const ON = 'font-size:0.692em; padding:1px 7px; border-radius:10px; font-weight:bold; cursor:pointer; user-select:none; background:rgba(52,168,83,0.18); color:#34a853; border:1px solid rgba(52,168,83,0.3);';
const OFF = 'font-size:0.692em; padding:1px 7px; border-radius:10px; font-weight:bold; cursor:pointer; user-select:none; background:rgba(255,255,255,0.06); color:rgba(255,255,255,0.35); border:1px solid rgba(255,255,255,0.1);';
const busyControls = new WeakMap();
export const isScheduleControlBusy = control => busyControls.has(control);
export function setScheduleControlBusy(control, busy, token) {
    if (busy) { const owner = Symbol('schedule-control'); busyControls.set(control, owner); control.disabled = true; return owner; }
    if (token !== undefined && busyControls.get(control) !== token) return false;
    busyControls.delete(control);
    control.disabled = busy;
    return true;
}
export function holdScheduleControl(control, signal = getChatViewSignal(), onRelease = () => {}) {
    if (signal.aborted) return () => {};
    const token = setScheduleControlBusy(control, true);
    const release = () => {
        signal.removeEventListener('abort', release);
        if (setScheduleControlBusy(control, false, token)) onRelease();
    };
    signal.addEventListener('abort', release, { once: true });
    return release;
}
export function memoScheduleMinutes(memo) {
    const block = String(memo || '').match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i)?.[1];
    return block ? (parseInWorldTime(extractCurrentTimeStr(block)) ?? -1) : -1;
}
export function worldScheduleStatus(state) {
    const label = state.worldProgressionLastFiredPeriodLabel || '';
    const last = label ? (parseInWorldTime(label) ?? -1) : -1;
    const base = last >= 0 ? last : memoScheduleMinutes(state.currentMemo);
    const override = state.worldProgressionNextDueAtMinutes;
    const next = Number.isSafeInteger(override) && override >= 0 ? override : base >= 0 ? base + (state.worldProgressionIntervalHours || 24) * 60 : -1;
    return { last: label || 'Never', next: next >= 0 ? formatInWorldTime(next, state) : '—',
        enabled: Boolean(state.worldProgressionEnabled) };
}
export function evolutionScheduleStatus(state, currentSiteId = '') {
    const schedule = summarizeMapEvolutionSchedule(state.mapEvolutionLastFiredBySite, {
        nextDueBySite: state.mapEvolutionNextDueBySite,
        intervalHours: state.mapEvolutionIntervalHours, currentMinutes: memoScheduleMinutes(state.currentMemo),
        intervalHoursFor: evolutionIntervalHoursForSettings(state, currentSiteId || state.mapEvolutionLastSiteId || ''),
    });
    return { last: schedule.lastMins >= 0 ? formatInWorldTime(schedule.lastMins, state) : 'Never',
        next: schedule.nextMins >= 0 ? formatInWorldTime(schedule.nextMins, state) : '—', enabled: state.mapEvolutionEnabled !== false };
}
function elements(root, selector) {
    if (root?.querySelectorAll) return root.querySelectorAll(selector);
    const node = root?.querySelector?.(selector); return node ? [node] : [];
}
function paint(root, status, { last, next, badge, reset }, available) {
    for (const id of last) for (const node of elements(root, `#${id}`)) node.textContent = status.last;
    for (const id of next) for (const node of elements(root, `#${id}`)) node.textContent = status.next;
    for (const node of elements(root, `#${badge}`)) { node.textContent = status.enabled ? 'ON' : 'OFF'; node.style.cssText = status.enabled ? ON : OFF; }
    for (const node of elements(root, `#${reset}`)) node.disabled = busyControls.has(node) || !available;
    return status;
}

/** Direct render services: no installed callbacks, settings facade or pending editor values. */
export function renderWorldScheduleStatus(root = globalThis.document, { state = readWorldPanelState() } = {}) {
    return paint(root, worldScheduleStatus(state), {
        last: ['rpg_world_progression_last_fired', 'rpg_world_progression_last_report_val', 'rt-agent-world-last-fired'],
        next: ['rpg_world_progression_next_report_val', 'rt-agent-world-next-fire'],
        badge: 'rt-agent-world-enabled-badge', reset: 'rt-agent-world-reset-timeline',
    }, state.available);
}
export function renderEvolutionScheduleStatus(root = globalThis.document, { state = readEvolutionPanelState(), currentSiteId = '' } = {}) {
    return paint(root, evolutionScheduleStatus(state, currentSiteId), {
        last: ['rpg_map_evolution_last_fired', 'rpg_map_evolution_last_report_val', 'rt-agent-map-evo-last-fired'],
        next: ['rpg_map_evolution_next_report_val', 'rt-agent-map-evo-next-fire'],
        badge: 'rt-agent-map-evo-enabled-badge', reset: 'rt-agent-map-evo-reset-timeline',
    }, state.available);
}
