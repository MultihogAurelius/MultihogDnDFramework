import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { openEvolutionSiteEditor } from './evolution-site-editor.js';
import { evolutionIntervalHoursForSettings, getSiteEvolutionIntervalOverride } from '../extensions/multihog/map-evolution-lib.js';
import { renderEvolutionScheduleStatus, holdScheduleControl } from './schedule-status.js';
import { refreshNativeScheduleControls } from './native-schedule-controls.js';
import { refreshNativeAgentConfiguration } from './native-agent-configuration.js';
import { bindEvolutionNextDueControl } from './evolution-next-due-control.js';
import { isLorebookTaskRunning as isRouterRunning, isUpdaterTaskRunning as isMapUpdaterRunning } from '../chat-submission-service.js';
import { runMapEvolutionPass, isMapEvolutionRunning } from '../extensions/multihog/map-evolution.js';

function notifyMapEvolutionPassResult(result) {
    const skipped = result?.skipped;
    if (skipped === 'location_mapping_off' || skipped === 'dungeon_reality_off') toastr.warning('Persistent Maps is off.', 'Map Evolution');
    else if (skipped === 'no_maps' || skipped === 'no_active_map' || skipped === 'no_matching_sites' || skipped === 'no_selection') toastr.warning('No mapped site to evolve.', 'Map Evolution');
    else if (skipped === 'disabled') toastr.warning('Map Evolution is disabled.', 'Map Evolution');
    else if (skipped === 'busy') toastr.warning('An agent is already running.', 'Map Evolution');
    else if (skipped === 'stopped') toastr['info']('Stopped.', 'Map Evolution');
    else if (result?.baseline) toastr['info']('Interval baseline stamped. Evolution will fire after the interval elapses.', 'Map Evolution');
    else if (result?.ok && result?.applied === 0) toastr['info']('Nothing durable changed.', 'Map Evolution');
    else if (result?.ok) toastr['success']('Map Evolution applied.', 'Map Evolution');
    else toastr.error('Could not apply a valid evolution update.', 'Map Evolution');
}


let evolutionSiteEditor = null;
let evolutionSiteReadSequence = 0;
function currentEvolutionSiteEditor() {
    if (!evolutionSiteEditor?.isCurrent()) throw new Error('Refresh the mapped-site list in this campaign before editing.');
    return evolutionSiteEditor;
}
async function persistMapEvolutionSelectedRootsFromUi(editor = currentEvolutionSiteEditor()) {
    if (!editor.isCurrent() || evolutionSiteEditor !== editor) return null;
    const ids = [];
    $('#rpg_map_evolution_selected_list input[type="checkbox"]:checked').each(function () {
        ids.push(String($(this).attr('data-site-id') || ''));
    });
    const result = await editor.select(ids);
    return result.ok ? editor.view.selectedIds : null;
}
async function persistMapEvolutionIntervalOverrideFromUi(editor, siteId, rawValue) {
    if (!editor.isCurrent() || evolutionSiteEditor !== editor) return;
    const text = String(rawValue || '').trim();
    const hours = text === '' ? null : Number(text);
    const result = await editor.interval(siteId, hours);
    if (result.ok && editor.isCurrent() && evolutionSiteEditor === editor) await refreshMapEvolutionSelectedList({ editor });
}

function formatMapEvolutionCadence(hours) {
    const totalMinutes = Math.max(0, Math.round(Number(hours) * 60));
    if (!totalMinutes) return 'skip';
    const wholeHours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return [wholeHours ? `${wholeHours}h` : '', minutes ? `${minutes}m` : ''].filter(Boolean).join(' ');
}

export async function refreshMapEvolutionSelectedList({ editor: acceptedEditor } = {}) {
    const target = getChatIdentity(), fence = getChatViewSignal();
    const $list = $('#rpg_map_evolution_selected_list');
    if (!$list.length) return;
    if (evolutionSiteEditor?.isCurrent() && evolutionSiteEditor.pending) return;
    const sequence = ++evolutionSiteReadSequence;
    let editor;
    try {
        editor = acceptedEditor || await openEvolutionSiteEditor();
    } catch (error) {
        if (fence.aborted || getChatIdentity().chatId !== target.chatId || sequence !== evolutionSiteReadSequence) return;
        console.warn('[RPG Tracker] Failed to list mapped sites for Map Evolution:', error);
        $list.empty().append($('<i>').text('Mapped sites unavailable. Reload before editing.'));
        return;
    }
    if (fence.aborted || getChatIdentity().chatId !== target.chatId || !editor.isCurrent() || sequence !== evolutionSiteReadSequence) return;
    evolutionSiteEditor = editor;
    const view = editor.view;
    const sites = view.sites.map(site => ({ entryId: site.id, siteRoot: site.label, current: site.current }));
    $list.empty();
    if (!sites.length) {
        $list.append($('<i>').css({ opacity: '0.6', fontSize: '0.85em' }).text('No mapped sites in this chat.'));
        $('#rpg_map_evolution_site_list_header').hide();
        updateMapEvolutionScheduleDisplay();
        return;
    }
    $('#rpg_map_evolution_site_list_header').show();
    const selected = new Set(view.selectedIds);
    const currentRoot = sites.find(site => site.current)?.entryId || '';
    const inheritedFor = evolutionIntervalHoursForSettings({
        ...view.policy,
        mapEvolutionIntervalHoursBySite: {},
    }, currentRoot);
    const overrides = view.intervals;
    for (const site of sites) {
        const $input = $('<input type="checkbox">')
            .attr('data-site-id', site.entryId)
            .prop('checked', selected.has(site.entryId));
        const label = site.current ? `${site.siteRoot} (current)` : site.siteRoot;
        const inherited = inheritedFor(site.entryId);
        const overrideHours = getSiteEvolutionIntervalOverride(overrides, site.entryId);
        const hasOverride = overrideHours != null;
        const inheritText = inherited === 0
            ? (site.current ? 'Automatic: skip (current map)' : 'Automatic: skip (other maps)')
            : (site.current ? `Automatic: ${formatMapEvolutionCadence(inherited)} (current map)` : `Automatic: ${formatMapEvolutionCadence(inherited)} (other maps)`);
        const $inherit = $('<div>').css({
            fontSize: '0.75em',
            opacity: hasOverride ? '0.45' : '0.65',
            lineHeight: '1.3',
            marginTop: '2px',
        }).text(hasOverride ? `Override · was ${formatMapEvolutionCadence(inherited)}` : inheritText);
        const $hours = $('<input type="text" inputmode="numeric" pattern="[0-9]*" class="text_pole">')
            .attr({
                'data-site-id': site.entryId,
                min: '0',
                max: '168',
                placeholder: '—',
                title: hasOverride
                    ? 'Custom automatic interval for this map. Clear the box to inherit Other maps / Current map again. 0 skips automatic ticks.'
                    : 'Leave blank to inherit Other maps / Current map. Fill only to override this map\'s automatic timer. 0 skips automatic ticks. Independent of the Run now checkbox.',
            })
            .css({ width: '56px', minWidth: '56px', fontSize: '0.85em', textAlign: 'center', boxSizing: 'border-box' })
            .val(hasOverride ? String(overrideHours) : '');
        $hours.on('change', async function () {
            if (!editor.isCurrent() || evolutionSiteEditor !== editor) return;
            const release = holdScheduleControl(this);
            try { await persistMapEvolutionIntervalOverrideFromUi(editor, site.entryId, String($(this).val() || '')); }
            catch (error) { if (editor.isCurrent()) { $(this).val(overrideHours ?? ''); toastr.error(error.message, 'Evolution site edit failed'); } }
            finally { release(); }
        });
        const $row = $('<div>').css({
            display: 'flex',
            alignItems: 'flex-start',
            gap: '8px',
            padding: '4px 0',
        });
        const $name = $('<span>').css({ flex: '1', minWidth: '0' }).append(
            $('<div>').text(label),
            $inherit,
        );
        const $item = $('<label class="checkbox_label">').css({
            fontSize: '0.9em',
            display: 'flex',
            alignItems: 'flex-start',
            gap: '6px',
            flex: '1',
            minWidth: '0',
            margin: '0',
        }).append($input.css({ marginTop: '2px' }), $name);
        $input.on('change', async function () {
            if (!editor.isCurrent() || evolutionSiteEditor !== editor) return;
            const release = holdScheduleControl(this);
            try {
                const ids = await persistMapEvolutionSelectedRootsFromUi(editor);
                if (ids && editor.isCurrent() && evolutionSiteEditor === editor) await refreshMapEvolutionSelectedList({ editor });
            } catch (error) {
                if (editor.isCurrent()) { $(this).prop('checked', selected.has(site.entryId)); toastr.error(error.message, 'Evolution site selection failed'); }
            } finally { release(); }
        });
        const $interval = $('<div>').css({
            display: 'flex',
            alignItems: 'center',
            gap: '4px',
            width: '72px',
            flex: '0 0 72px',
            justifyContent: 'flex-end',
            paddingTop: '1px',
        }).append($hours, $('<span>').css({ fontSize: '0.75em', opacity: '0.55' }).text('h'));
        $row.append($item, $interval);
        $list.append($row);
    }
    updateMapEvolutionScheduleDisplay(currentRoot);
}


function updateMapEvolutionScheduleDisplay(currentRoot = '') {
    renderEvolutionScheduleStatus(globalThis.document, { currentSiteId: currentRoot });
}

export function applyMapEvolutionTickSettingsToUi() {
    refreshNativeScheduleControls();
    refreshNativeAgentConfiguration();
    void refreshMapEvolutionSelectedList();
    updateMapEvolutionScheduleDisplay();
}

let boundSiteList = null;
export function bindEvolutionSiteControls() {
    const list = document.getElementById('rpg_map_evolution_selected_list');
    if (!list || list === boundSiteList) return;
    boundSiteList = list;
    evolutionSiteReadSequence++;
    evolutionSiteEditor = null;
    $('#rpg_map_evolution_selected_refresh').on('click', function () {
        void refreshMapEvolutionSelectedList();
    });
    for (const mode of ['all', 'none', 'current']) {
        $(`#rpg_map_evolution_selected_${mode}`).on('click', async function () {
            let editor;
            const release = holdScheduleControl(this);
            try {
                editor = currentEvolutionSiteEditor();
                const result = await editor.selectMode(mode);
                if (result.ok && editor.isCurrent() && evolutionSiteEditor === editor) await refreshMapEvolutionSelectedList({ editor });
            } catch (error) {
                if (!editor || editor.isCurrent()) toastr.error(error.message, 'Evolution site selection failed');
            } finally { release(); }
        });
    }
    $('#rpg_map_evolution_evolve_now').on('click', async function () {
        let editor;
        const release = holdScheduleControl(this);
        try {
            editor = currentEvolutionSiteEditor();
            const roots = await persistMapEvolutionSelectedRootsFromUi(editor);
            if (!roots || !editor.isCurrent() || evolutionSiteEditor !== editor) return;
            if (!roots.length) {
                toastr.warning('Check at least one mapped site.', 'Map Evolution');
                return;
            }
            if (isRouterRunning() || isMapUpdaterRunning() || isMapEvolutionRunning()) {
                toastr.warning('An agent is already running.', 'Map Evolution');
                return;
            }
            toastr.info('Starting Map Evolution pass...');
            const result = await runMapEvolutionPass({ trigger: 'manual', isManual: true, siteIds: roots });
            if (editor.isCurrent() && evolutionSiteEditor === editor) {
                notifyMapEvolutionPassResult(result);
                updateMapEvolutionScheduleDisplay();
            }
        } catch (error) {
            if (!editor || editor.isCurrent()) toastr.error(error.message, 'Map Evolution failed');
        } finally { release(); }
    });
    bindEvolutionNextDueControl(document.getElementById('rpg_map_evolution_btn_override_next'));
    $('#rpg_map_evolution_testing_ground').on('click', async function () {
        const { openMapEvolutionTestingGround } = await import('../extensions/multihog/src/ui/panel/panel-map-evolution-debug.js');
        await openMapEvolutionTestingGround();
    });


}
