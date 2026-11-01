import { buildImmersionSceneState, loadLocationEntryByPath, loadNpcEntryByKey, renderImmersionViewHtml } from '../../../immersion.js';
import { showLocationImageSettingsMenu } from '../../../../../multihog/visual-settings-dialogs.js';
import { runtimeState } from '../../app/runtime-state.js';
import { isLocationMappingEnabled } from '../../state/section-enabled.js';
import {
    bindDungeonMapEmbedEvents,
    captureDungeonMapViewport,
    isDungeonMapDetached,
    reattachDungeonMapPanel,
    restoreDungeonMapViewport,
    updateDetachedDungeonMapPanel,
} from './dungeon-map-panel.js';
import { createCoalescedRefresh } from './refresh-coalescer.js';
import { readSceneViewState as readAcknowledgedSceneState } from '../../../../../multihog/scene-state.js';
import { readVisualChatId } from '../../../../../multihog/visual-state.js';

/** Manages the Lorebook Agent Scene View and its Records/Visuals/Map UI. */
export function createSceneViewController({
    readPanel,
    buildImmersionSceneState,
    readSceneViewState = readAcknowledgedSceneState,
    readCampaignId = readVisualChatId,
    loadLocationEntryByPath,
    loadNpcEntryByKey,
    renderImmersionViewHtml,
    showLocationImageSettingsMenu,
}) {
        if (typeof readPanel !== 'function') throw new TypeError('A scene panel reader is required.');
        let activeMap = null;
        const resetSceneView = () => { activeMap = null; };
        const hasActiveDungeonMap = () => Boolean(activeMap && readPanel() && activeMap.chatId === readCampaignId() && activeMap.available);
        const runSceneAction = async (action) => {
            try {
                await action();
            } catch (error) {
                if (error?.code === 'CAMPAIGN_CHANGED') return;
                console.error('[Multihog] Scene action failed:', error);
                toastr.error(error?.message || 'The scene action failed.', 'Visuals/Map');
            }
        };
        const openMappedLocation = async (path, scene) => {
            if (!scene) return;
            scene.assertCurrent?.();
            const item = await loadLocationEntryByPath(path);
            scene.assertCurrent?.();
            const opener = runtimeState.openLocationDetail;
            if (item && typeof opener === 'function') {
                await opener(item, path);
                return;
            }
            if (path) {
                toastr.info(`No location record for "${path}" yet.`, 'Visuals/Map');
            }
        };

        const mapHandlers = (scene) => ({
            onAreaClick: path => runSceneAction(() => openMappedLocation(path, scene)),
            onDetach: () => { void refreshImmersionView(); },
            onReattach: () => { void refreshImmersionView(); },
        });

        const bindImmersionViewEvents = (scene) => {
            const root = readPanel()?.querySelector('#rt-agent-immersion-view');
            if (!root) return;

            const hero = root.querySelector('.rt-immersion-hero-wrap');
            if (hero) {
                const activateHero = async () => {
                    scene.assertCurrent?.();
                    const path = hero.getAttribute('data-loc-path');
                    const raw = hero.getAttribute('data-loc-raw');
                    if (path) {
                        const item = await loadLocationEntryByPath(path, scene.locationId);
                        scene.assertCurrent?.();
                        if (!item) return;
                        await showLocationImageSettingsMenu(
                            item.label,
                            () => refreshImmersionView(),
                            item?.content || '',
                            { entryId: item.id },
                        );
                    } else if (raw) {
                        toastr.info(`No lore match for "${raw}". Add a Locations entry or check the name.`, 'Visuals/Map');
                    }
                };
                hero.addEventListener('click', () => { void runSceneAction(activateHero); });
                hero.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        void runSceneAction(activateHero);
                    }
                });
            }

            root.querySelectorAll('.rt-immersion-npc-tile').forEach(tile => {
                tile.addEventListener('click', (e) => {
                    e.stopPropagation();
                    void runSceneAction(async () => {
                        scene.assertCurrent?.();
                        if (tile.getAttribute('data-is-pc') === '1') {
                            let opener = runtimeState.openPcDetail;
                            if (typeof opener !== 'function') {
                                await runtimeState.refreshAgentManifest();
                                scene.assertCurrent?.();
                                opener = runtimeState.openPcDetail;
                            }
                            if (typeof opener === 'function') {
                                await opener(false);
                            }
                            return;
                        }
                        const entryId = tile.getAttribute('data-npc-entry-id');
                        if (!entryId) return;
                        const item = await loadNpcEntryByKey(entryId);
                        scene.assertCurrent?.();
                        let opener = runtimeState.openNpcDetail;
                        let parseRel = runtimeState.parseNpcRelationship;
                        if (typeof opener !== 'function' || typeof parseRel !== 'function') {
                            await runtimeState.refreshAgentManifest();
                            scene.assertCurrent?.();
                            opener = runtimeState.openNpcDetail;
                            parseRel = runtimeState.parseNpcRelationship;
                        }
                        if (item && typeof opener === 'function' && typeof parseRel === 'function') {
                            await opener(item, parseRel(entryId));
                        }
                    });
                });
            });

            bindDungeonMapEmbedEvents(root, { scene, ...mapHandlers(scene) });
        };

        const syncAgentImmersionUi = () => {
            const agentPanel = readPanel();
            if (!agentPanel) return;
            const s = readSceneViewState();
            const immersionEl = agentPanel.querySelector('#rt-agent-immersion-view');
            const manifestEl = agentPanel.querySelector('#rt-agent-manifest-list');
            const recordsBtn = agentPanel.querySelector('#rt-agent-view-mode-records');
            const vizBtn = agentPanel.querySelector('#rt-agent-view-mode-visualization');
            const viewModeSwitch = agentPanel.querySelector('#rt-agent-view-mode-switch');
            const campaignTitle = agentPanel.querySelector('#rt-agent-campaign-header-title');
            const visualsAvailable = !!s.locationImages || hasActiveDungeonMap();
            const showImmersion = visualsAvailable && !!s.agentImmersionMode;

            if (viewModeSwitch) viewModeSwitch.style.display = visualsAvailable ? '' : 'none';
            if (campaignTitle) campaignTitle.style.display = visualsAvailable ? 'none' : 'block';
            if (immersionEl) immersionEl.style.display = showImmersion ? 'flex' : 'none';
            if (manifestEl) manifestEl.style.display = showImmersion ? 'none' : 'flex';
            if (recordsBtn) {
                recordsBtn.classList.toggle('rt-agent-view-mode-btn-active', !showImmersion);
                recordsBtn.setAttribute('aria-selected', !showImmersion ? 'true' : 'false');
            }
            if (vizBtn) {
                vizBtn.classList.toggle('rt-agent-view-mode-btn-active', showImmersion);
                vizBtn.setAttribute('aria-selected', showImmersion ? 'true' : 'false');
            }
        };

        const performImmersionRefresh = async () => {
            const agentPanel = readPanel();
            if (!agentPanel) { resetSceneView(); return; }
            const campaignId = readCampaignId();
            const s = readSceneViewState();
            if (!campaignId) {
                resetSceneView();
                syncAgentImmersionUi();
                if (isDungeonMapDetached()) reattachDungeonMapPanel();
                const container = agentPanel.querySelector('#rt-agent-immersion-view');
                if (container) container.innerHTML = '';
                return;
            }
            try {
                const scene = await buildImmersionSceneState();
                scene.assertCurrent?.();
                if (campaignId !== readCampaignId() || agentPanel !== readPanel()) return;
                activeMap = { chatId: campaignId, available: Boolean(scene.dungeonMap) };
                syncAgentImmersionUi();
                if (isDungeonMapDetached()) {
                    if (scene.dungeonMap) {
                        updateDetachedDungeonMapPanel(scene, mapHandlers(scene));
                    } else {
                        // Turning the component off must close a previously
                        // detached map window rather than leaving stale UI.
                        reattachDungeonMapPanel();
                    }
                }

                const showImmersion = s.agentImmersionMode && (s.locationImages || hasActiveDungeonMap());
                if (!showImmersion) return;
                const container = agentPanel.querySelector('#rt-agent-immersion-view');
                if (!container || agentPanel.style.display === 'none') return;
                // Rebuilding the scene also recreates the graph's overflow element.
                // Retain its pan position across Map Updater and other scene refreshes.
                const mapViewport = captureDungeonMapViewport(container);
                container.innerHTML = renderImmersionViewHtml(scene);
                restoreDungeonMapViewport(container, mapViewport);
                bindImmersionViewEvents(scene);
            } catch (err) {
                if (err?.code === 'CAMPAIGN_CHANGED' || campaignId !== readCampaignId() || agentPanel !== readPanel()) return;
                console.error('[RPG Tracker] Scene view refresh failed:', err);
                resetSceneView();
                syncAgentImmersionUi();
                const container = agentPanel.querySelector('#rt-agent-immersion-view');
                if (container) {
                    container.innerHTML = '<div style="text-align:center;opacity:0.5;font-size:0.769em;padding:10px;">Failed to load scene view.</div>';
                }
            }
        };
        const refreshImmersionView = createCoalescedRefresh(performImmersionRefresh);

        const initializeSceneView = () => {
            resetSceneView();
            if (isDungeonMapDetached()) {
                const enabled = isLocationMappingEnabled(readSceneViewState());
                if (enabled) {
                    updateDetachedDungeonMapPanel(null, mapHandlers());
                } else {
                    reattachDungeonMapPanel();
                }
            }
        };

    return Object.freeze({ syncAgentImmersionUi, refreshImmersionView, hasActiveDungeonMap, resetSceneView, initializeSceneView });
}

/** The mounted scene owns its derived UI state; no callback registration or persisted mirror. */
export const { syncAgentImmersionUi, refreshImmersionView, hasActiveDungeonMap, resetSceneView, initializeSceneView } = createSceneViewController({
    readPanel: () => globalThis.document?.getElementById('rpg-tracker-agent'),
    buildImmersionSceneState, loadLocationEntryByPath, loadNpcEntryByKey, renderImmersionViewHtml, showLocationImageSettingsMenu,
});
