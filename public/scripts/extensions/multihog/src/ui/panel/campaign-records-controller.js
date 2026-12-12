import { Popup } from '../../../../../popup.js';
import { showNpcDetail } from '../../../../../multihog/npc-detail-dialog.js';
import { manifestDrafts } from '../../../../../multihog/manifest-edit-drafts.js';
import { renderRelTierRow } from '../../../../../multihog/relationship-tier-view.js';
import { showPlayerCardDetail } from '../../../../../multihog/player-card-dialog.js';
import { saveCampaignNpcToLibrary } from '../../../../../multihog/campaign-card-library.js';
import { fileToDataUrl } from '../../../../../multihog/image-file.js';
import { isLorebookTaskRunning as isRouterRunning } from '../../../../../chat-submission-service.js';
import { createPlayerCardEditor } from '../../../../../multihog/player-card-editor.js';
import { captureLorebookTask } from '../../../../../multihog/lorebook-actions.js';
import { getChatIdentity, getChatViewSignal } from '../../../../../chat-state-client.js';
import { readVisualState } from '../../../../../multihog/visual-state.js';
import { readSceneViewState } from '../../../../../multihog/scene-state.js';
import { readCampaignRecordsView, readNpcRelationshipView, readNpcRelationship, readLocationMappingPreferences } from '../../../../../multihog/campaign-records-view.js';
import { readCampaignMaps } from '../../../../../multihog/campaign-lore-views.js';
import { showLocationDisplaySettings } from '../../../../../multihog/location-display-settings.js';
import { showNpcCardSettings } from '../../../../../multihog/npc-card-settings.js';
import { showLocationDetail } from '../../../../../multihog/location-detail-dialog.js';
import { refreshImmersionView, hasActiveDungeonMap, initializeSceneView } from './panel-scene-view.js';
import { createCoalescedRefresh } from './refresh-coalescer.js';
import { getCardAppearanceSynopsis as buildCardAppearanceSynopsis } from './card-synopsis.js';
import { refreshNativeAgentConfiguration } from '../../../../../multihog/native-agent-configuration.js';
import { extractDungeonMapSection, parseDungeonMapDocument, stripDungeonMapSection } from '../../../dungeon-reality.js';
import { groupLorebookManifest } from './lorebook-display-groups.js';
import { readStateComponent } from '../../state/sqlite-state-store.js';
import { isLocationMappingEnabled } from '../../state/section-enabled.js';
import { openDungeonMapReadablePopup } from './dungeon-map-panel.js';
import { refreshRenderedView } from '../../../../../multihog/tracker-view.js';
import { refreshAgentManifestNow, refreshLorebookAgentViewsNow } from '../../../../../multihog/agent-view-refresh.js';
import { showPortraitSettingsMenu, showLocationImageSettingsMenu } from '../../../../../multihog/visual-settings-dialogs.js';
import { getNpcRelationshipMax, clampRelationshipValue, relationshipBarPct } from '../../../state-manager.js';
import { escapeHtml, sanitizeLorebookRecordContent } from '../../../memo-processor.js';
import { escapeHtmlWithColor } from '../../../renderer.js';
import { getLorebookManifest, deleteDungeonMapFromLocationEntry } from '../../../router.js';
import { listMappedEvolutionSites } from '../../../map-evolution.js';
import { scaleImageToLandscape, applyPortraitData, applyLocationImageData, resolveLocationImageWithMeta, buildLocationPath, resolvePortraitSrcForPlayerCharacter } from '../../../portraits.js';
import { lookupCustomPortraitSrc } from '../../../portrait-storage.js';
import { openNpcSectionEditor, openPcSectionEditor } from '../../../ui-editors.js';
import { renderActiveLoreView as renderRouter } from '../../../../../multihog/active-lore-view.js';
import { createManifestPinAction } from './manifest-pin-control.js';
import { createManifestEntryActions } from './manifest-entry-actions.js';
import { substituteParams as substituteDisplayMacros } from '../../../../../../script.js';

/** Each mounted Campaign Records panel owns its renderer, drafts and refresh queue. */
const views = new WeakMap();

export function mountCampaignRecordsView({ agentPanel, openMapsGuide, openNpcCreatorDialog, promptAndCreateMappedLocation, promptAndRunLorebookAgentMap, renderAgentModules }) {
    if (!agentPanel) throw new TypeError('Campaign Records requires its mounted panel.');
    if (views.has(agentPanel)) return views.get(agentPanel);
    let _manifestRenderGen = 0;
    const toggleManifestPin = createManifestPinAction({ refreshManifest: source => refreshManifest(source), renderRouter });
    const entryActions = createManifestEntryActions({ refreshManifest: source => refreshManifest(source), renderRouter });
        // Tracks which lorebook folders are open across refreshes
        const _manifestOpenFolders = new Set();
        // Tracks which manifest entry subfolders are open
        const _manifestOpenSubFolders = new Set();
        // Unsaved form text belongs to manifestDrafts, keyed by captured chat and entry.
        // Tracks entries whose body is currently expanded
        const _openEntries = new Set();

        const openDungeonMapPopup = async (item) => {
            if (!isLocationMappingEnabled(readLocationMappingPreferences())) return;
            let mapDocument = null;
            let siteLabel = item?.path || item?.label || 'Dungeon Map';
            const embedded = extractDungeonMapSection(item?.content);
            if (embedded) {
                mapDocument = parseDungeonMapDocument(embedded, siteLabel).document;
            } else if (item?.id) {
                try {
                    const { sites } = await readCampaignMaps();
                    const match = (sites || []).find(site => site.entryId === item.id);
                    if (match?.document) {
                        mapDocument = match.document;
                        siteLabel = match.siteRoot || mapDocument.site || siteLabel;
                    }
                } catch (error) {
                    toastr.error(error?.message || 'Could not load that map.', 'Lorebook Agent');
                    return;
                }
            }
            if (!mapDocument) return;
            await openDungeonMapReadablePopup(mapDocument, {
                siteId: item.id,
                siteLabel: mapDocument.site || siteLabel,
            });
        };

        /**
         * @param {object} item - manifest row from getLorebookManifest
         * @param {{ stale?: boolean, dirty?: {content:string, keys:string, comment:string} | null, isNpcEntry?: boolean }} [opts]
         */
        const buildEntryBody = (item, entryHdr, opts = {}) => {
            const isNpcEntry = !!opts.isNpcEntry;
            const body = document.createElement('div');
            body.style.cssText = 'display:none; padding:4px 4px 6px 12px; flex-direction:column; gap:5px;';
            body.dataset.entryId = item.id;

            const staleBadge = document.createElement('div');
            staleBadge.className = 'rt-agent-manifest-stale';
            staleBadge.style.cssText = 'display:' + (opts.stale ? 'block' : 'none') + '; font-size:9px; color:#ffa500; font-style:italic;';
            staleBadge.textContent = 'Unsaved edits. If this entry changed elsewhere, cancel and reopen it before saving.';
            body.appendChild(staleBadge);

            // ── Read-only view (default when expanded) ─────────────────
            const readPane = document.createElement('div');
            readPane.className = 'rt-agent-manifest-read';
            readPane.style.cssText = 'display:flex; flex-direction:column; gap:4px;';

            const keysRead = document.createElement('div');
            keysRead.style.cssText = 'font-size:9px; opacity:0.55; color:var(--rt-text-muted); font-family:var(--rt-font-mono);';
            keysRead.textContent = '[' + item.keys.join(', ') + ']';

            const coreRead = document.createElement('div');
            coreRead.className = 'rt-agent-core-block';
            coreRead.style.display = 'none';

            const contentRead = document.createElement('div');
            contentRead.className = 'rt-agent-dynamic-block';
            contentRead.style.cssText = 'font-size:10px; opacity:0.88; color:var(--rt-text); line-height:1.45; white-space:pre-wrap; word-break:break-word; overflow-y:auto;';

            const syncReadFromItem = () => {
                keysRead.textContent = '[' + item.keys.join(', ') + ']';
                const raw = stripDungeonMapSection(item.content || '');
                const coreMatch = raw.match(/\[CORE\]([\s\S]*?)\[\/CORE\]/i);
                const coreText = (item.renderedCore || coreMatch?.[1] || '').trim();
                const dynamic = sanitizeLorebookRecordContent(
                    raw.replace(/\[CORE\][\s\S]*?\[\/CORE\]/gi, '').trim()
                );

                if (!isNpcEntry && coreText) {
                    coreRead.style.display = 'block';
                    coreRead.innerHTML = `<div class="rt-agent-core-label">Permanent</div><div class="rt-agent-core-text">${escapeHtmlWithColor(substituteDisplayMacros(coreText))}</div>`;
                } else {
                    coreRead.style.display = 'none';
                    coreRead.innerHTML = '';
                }

                if (isNpcEntry) {
                    contentRead.textContent = substituteDisplayMacros(dynamic) || '(No campaign history recorded yet)';
                    contentRead.style.display = 'block';
                } else if (dynamic) {
                    contentRead.textContent = substituteDisplayMacros(dynamic);
                    contentRead.style.display = 'block';
                } else if (coreText) {
                    contentRead.style.display = 'none';
                } else {
                    contentRead.textContent = substituteDisplayMacros(raw) || '(Empty)';
                    contentRead.style.display = 'block';
                }
            };
            syncReadFromItem();

            const cleanBtn = entryHdr.querySelector('.rt-agent-entry-clean');
            const editBtn = entryHdr.querySelector('.rt-agent-entry-edit');
            const delBtn = entryHdr.querySelector('.rt-agent-entry-delete');
            const pinBtn = entryHdr.querySelector('.rt-agent-entry-pin');

            readPane.appendChild(keysRead);
            readPane.appendChild(coreRead);
            readPane.appendChild(contentRead);
            body.appendChild(readPane);

            // ── Edit form (hidden until Edit) ─────────────────────────────
            const editPane = document.createElement('div');
            editPane.className = 'rt-agent-manifest-edit';
            editPane.style.cssText = 'display:none; flex-direction:column; gap:5px;';

            const titleRow = document.createElement('div');
            titleRow.style.cssText = 'display:flex; gap:4px; align-items:center;';
            const titleLbl = document.createElement('span');
            titleLbl.style.cssText = 'font-size:9px; opacity:0.5; color:var(--rt-text-muted); flex-shrink:0;';
            titleLbl.textContent = 'Title:';
            const titleInp = document.createElement('input');
            titleInp.type = 'text';
            titleInp.className = 'rt-agent-manifest-inp-title';
            titleInp.value = item.label;
            titleInp.style.cssText = 'flex:1; background:rgba(0,0,0,0.35); color:var(--rt-text); border:1px solid rgba(255,255,255,0.12); border-radius:3px; font-size:9px; padding:2px 5px; min-width:0;';
            titleRow.appendChild(titleLbl);
            titleRow.appendChild(titleInp);
            editPane.appendChild(titleRow);

            const keysRow = document.createElement('div');
            keysRow.style.cssText = 'display:flex; gap:4px; align-items:center;';
            const keysLbl = document.createElement('span');
            keysLbl.style.cssText = 'font-size:9px; opacity:0.5; color:var(--rt-text-muted); flex-shrink:0;';
            keysLbl.textContent = 'Keys:';
            const keysInp = document.createElement('input');
            keysInp.type = 'text';
            keysInp.className = 'rt-agent-manifest-inp-keys';
            keysInp.value = item.keys.join(', ');
            keysInp.placeholder = 'keyword1, keyword2, …';
            keysInp.style.cssText = 'flex:1; background:rgba(0,0,0,0.35); color:var(--rt-text); border:1px solid rgba(255,255,255,0.12); border-radius:3px; font-size:9px; padding:2px 5px; font-family:var(--rt-font-mono); min-width:0;';
            keysRow.appendChild(keysLbl);
            keysRow.appendChild(keysInp);
            editPane.appendChild(keysRow);

            const contentArea = document.createElement('textarea');
            contentArea.className = 'rt-agent-manifest-ta-content';
            contentArea.value = item.content || '';
            contentArea.rows = 5;
            contentArea.style.cssText = 'width:100%; background:rgba(0,0,0,0.35); color:var(--rt-text); border:1px solid rgba(255,255,255,0.12); border-radius:3px; font-size:9px; padding:4px 5px; line-height:1.4; resize:vertical; box-sizing:border-box; font-family:var(--rt-font-mono);';

            const markDirty = () => {
                manifestDrafts.set(item, {
                    content: contentArea.value,
                    keys: keysInp.value,
                    comment: titleInp.value,
                });
            };
            titleInp.addEventListener('input', markDirty);
            keysInp.addEventListener('input', markDirty);
            contentArea.addEventListener('input', markDirty);
            editPane.appendChild(contentArea);

            const actions = document.createElement('div');
            actions.style.cssText = 'display:flex; gap:5px; justify-content:flex-end; align-items:center;';

            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.style.cssText = 'background:rgba(0,200,140,0.15); border:1px solid rgba(0,200,140,0.4); color:#00c88c; border-radius:3px; font-size:9px; padding:2px 8px; cursor:pointer;';
            saveBtn.textContent = 'Save';
            saveBtn.title = 'Save changes to lorebook';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.style.cssText = 'background:transparent; border:1px solid rgba(255,255,255,0.12); color:var(--rt-text-muted); border-radius:3px; font-size:9px; padding:2px 8px; cursor:pointer;';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.title = 'Close editor and discard unsaved changes';

            actions.appendChild(cancelBtn);
            actions.appendChild(saveBtn);
            editPane.appendChild(actions);
            body.appendChild(editPane);

            // Restore dirty / forced-edit state from refresh
            const d = opts.dirty;
            if (d) {
                if (d.comment !== undefined) titleInp.value = d.comment;
                if (d.keys !== undefined) keysInp.value = d.keys;
                if (d.content !== undefined) contentArea.value = d.content;
                readPane.style.display = 'none';
                editPane.style.display = 'flex';
            }

            if (cleanBtn) {
                cleanBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const cleanupTask = captureLorebookTask();
                    if (isRouterRunning()) {
                        // @ts-ignore
                        toastr.warning('Agent is already running.', 'Lorebook Agent');
                        return;
                    }

                    const promptHtml = `
                            <div style="text-align: left; font-size: 0.9em; line-height: 1.4;">
                                <p>You are triggering a targeted cleanup pass for <b>${escapeHtml(item.label)}</b>.</p>
                                <p style="margin-top: 8px;">Enter custom requirements for this entry's compression (e.g., <i>"Keep the personality section intact"</i> or <i>"Shorten to 3 concise bullet points"</i>):</p>
                                <textarea id="rt-entry-clean-instructions" style="width: 100%; height: 60px; background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.2); color: white; border-radius: 4px; padding: 5px; font-size: 12px; box-sizing: border-box; resize: none; margin-top: 5px;" placeholder="Leave blank for standard compression..."></textarea>
                            </div>
                        `;

                    let customInstructions = '';
                    const choice = await Popup.show.confirm('🧹 Targeted Entry Cleanup', promptHtml, {
                        okButton: 'Clean Entry',
                        cancelButton: 'Cancel',
                        onClose: popup => {
                            const input = /** @type {HTMLTextAreaElement|null} */ (popup.content.querySelector('#rt-entry-clean-instructions'));
                            customInstructions = input?.value.trim() || '';
                        },
                    });

                    if (choice && cleanupTask.isCurrent()) {
                        await cleanupTask.run({ mode: 'cleanup', entryIds: [item.id], instruction: customInstructions });
                    }
                });
            }

            if (editBtn) {
                editBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    titleInp.value = item.label;
                    keysInp.value = item.keys.join(', ');
                    contentArea.value = item.content || '';
                    const snap = manifestDrafts.get(item);
                    if (snap) {
                        if (snap.comment !== undefined) titleInp.value = snap.comment;
                        if (snap.keys !== undefined) keysInp.value = snap.keys;
                        if (snap.content !== undefined) contentArea.value = snap.content;
                    }
                    _openEntries.add(item.id);
                    body.style.display = 'flex';
                    entryHdr.parentElement?.classList.add('open');
                    readPane.style.display = 'none';
                    editPane.style.display = 'flex';
                });
            }

            saveBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                if (isRouterRunning()) {
                    // @ts-ignore
                    toastr.warning('Agent is running — wait for it to finish before saving.', 'Lorebook Agent');
                    return;
                }
                const newLabel = titleInp.value;
                const rawKeys = keysInp.value.split(',').map(k => k.trim()).filter(Boolean);
                await entryActions.edit(saveBtn, item, {
                    content: contentArea.value,
                    keys: rawKeys,
                    label: newLabel,
                }, { controls: [titleInp, keysInp, contentArea, cancelBtn], onCommitted: () => {
                    manifestDrafts.delete(item);
                    staleBadge.style.display = 'none';
                    if (!entryHdr.parentElement) _openEntries.delete(item.id);
                } });
            });

            cancelBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                manifestDrafts.delete(item);
                staleBadge.style.display = 'none';
                titleInp.value = item.label;
                keysInp.value = item.keys.join(', ');
                contentArea.value = item.content || '';
                syncReadFromItem();

                readPane.style.display = 'flex';
                editPane.style.display = 'none';

                if (!entryHdr.parentElement) {
                    body.style.display = 'none';
                    _openEntries.delete(item.id);
                    const card = body.previousElementSibling;
                    if (card && card.classList.contains('rt-npc-card')) card.classList.remove('open');
                }
            });

            if (delBtn) {
                delBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    if (confirm(`Delete lore entry "${item.label}"?`)) {
                        await entryActions.remove(delBtn, item, { onCommitted: () => {
                            manifestDrafts.delete(item);
                            _openEntries.delete(item.id);
                        } });
                    }
                });
            }

            if (pinBtn) {
                pinBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    await toggleManifestPin(pinBtn, item);
                });
            }

            return body;
        };

        initializeSceneView();

        /**
         * Copy a campaign NPC or Player Card (CORE + portrait) into the global library.
         * Identity cards are role-agnostic: a saved PC can later be an NPC, and vice versa.
         * @param {{ label?: string, name?: string, content?: string, keys?: string[] }} item
         */






        const getCardAppearanceSynopsis = (content) =>
            buildCardAppearanceSynopsis(content, substituteDisplayMacros);



        const performManifestRefresh = async (source = 'auto') => {
            if (agentPanel.isConnected === false) return;
            const chatId = getChatIdentity().chatId, signal = getChatViewSignal();
            const isCurrent = () => !signal.aborted && agentPanel.isConnected !== false && getChatIdentity().chatId === chatId;
            if (source === 'auto' && agentPanel.style.display === 'none') return;
            const s = readSceneViewState();
            const dungeonRealityEnabled = isLocationMappingEnabled(s);
            if (dungeonRealityEnabled || !s.locationImages || s.agentImmersionMode) {
                void refreshImmersionView().catch(() => {});
            }
            if (!isCurrent()) return;
            const visualsOpen = !!(s.agentImmersionMode && (s.locationImages || hasActiveDungeonMap()));
            if (visualsOpen) return;

            const list = agentPanel.querySelector('#rt-agent-manifest-list');
            if (!list) return;

            const gen = ++_manifestRenderGen;
            list.innerHTML = '';
            // Helper: escape HTML to prevent XSS and rendering issues
            const escapeHtml = (unsafe) => (unsafe || '').replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");

            try {
                const s = readCampaignRecordsView();
                const prefix = (s.routerCampaignPrefix || '').trim();
                const hasCampaign = getChatIdentity().state === 'loaded';
                // ── Player Character Rendering ──
                const playerCardEditor = hasCampaign ? createPlayerCardEditor() : null;
                if (playerCardEditor?.card) {
                    const pcEditor = playerCardEditor;
                    let pc = pcEditor.card;
                    if (!pc) throw new Error('The Player Card changed while loading Campaign Records.');

                    const desc = getCardAppearanceSynopsis(pc.bio || '');
                    const portraitSrc = resolvePortraitSrcForPlayerCharacter(s, pc.name);

                    const pcDiv = document.createElement('div');
                    pcDiv.className = 'rt-npc-card';
                    pcDiv.style.borderLeft = '3px solid #c4b5fd';
                    pcDiv.style.marginBottom = '12px';

                    const portraitHtml = portraitSrc
                        ? `<img src="${escapeHtml(portraitSrc)}" alt="${escapeHtml(pc.name)}">`
                        : `<div class="rt-npc-portrait-placeholder" style="color:#c4b5fd; border-color:rgba(120,80,220,0.5);">👤</div>`;

                    pcDiv.innerHTML = `
                        <div class="rt-npc-portrait-wrap">
                            ${portraitHtml}
                            <div class="rt-npc-portrait-gen-overlay" title="${portraitSrc ? 'Manage portrait' : 'Generate portrait'}">${portraitSrc ? '⚙️' : '🎨'}</div>
                        </div>
                        <div class="rt-npc-info">
                            <div class="rt-npc-name" style="color:#c4b5fd;">${escapeHtml(pc.name)}</div>
                            <div class="rt-npc-desc">${escapeHtml(desc)}</div>
                            <span class="rt-npc-status-badge active" style="background:rgba(120,80,220,0.15);color:#c4b5fd;border:1px solid rgba(120,80,220,0.5);">👤 Player Character</span>
                            <div class="rt-npc-actions">
                                <button class="rt-npc-action-btn rt-npc-view" title="View PC card"><i class="fa-solid fa-address-card"></i> Full PC Card</button>
                                <button class="rt-npc-action-btn rt-npc-library" title="Save to Library"><i class="fa-solid fa-bookmark"></i></button>
                                <button class="rt-npc-action-btn rt-npc-edit" title="Edit PC text"><i class="fa-solid fa-pen-to-square"></i></button>
                                <button class="rt-npc-action-btn rt-npc-delete" title="Unlink Player Character"><i class="fa-solid fa-link-slash"></i></button>
                            </div>
                        </div>
                    `;

                    const portraitWrap = pcDiv.querySelector('.rt-npc-portrait-wrap');
                    if (portraitWrap) {
                        portraitWrap.addEventListener('click', async (e) => {
                            e.stopPropagation();
                            if (typeof showPortraitSettingsMenu === 'function') {
                                const refreshBoth = () => {
                                    if (typeof refreshManifest === 'function') refreshManifest();
                                    if (typeof refreshRenderedView === 'function') refreshRenderedView();
                                };
                                await showPortraitSettingsMenu(pc.name, refreshBoth, pc.bio || '', { kind: 'player' });
                            }
                        });
                    }



                    const viewBtn = pcDiv.querySelector('.rt-npc-view');
                    if (viewBtn) {
                        viewBtn.addEventListener('click', async (e) => {
                            e.stopPropagation();
                            await showPlayerCardDetail(false, { editor: pcEditor });
                        });
                    }

                    const libBtn = pcDiv.querySelector('.rt-npc-library');
                    if (libBtn) {
                        libBtn.addEventListener('click', async (e) => {
                            e.stopPropagation();
                            await saveCampaignNpcToLibrary({
                                name: pc.name,
                                label: pc.name,
                                content: pc.bio || '',
                                keys: [pc.name],
                            }, { isPlayer: true });
                        });
                    }

                    const extEditBtn = pcDiv.querySelector('.rt-npc-edit');
                    if (extEditBtn) {
                        extEditBtn.addEventListener('click', async (e) => {
                            e.stopPropagation();
                            await showPlayerCardDetail(true, { editor: pcEditor });
                        });
                    }

                    const delBtn = pcDiv.querySelector('.rt-npc-delete');
                    if (delBtn) {
                        delBtn.addEventListener('click', async (e) => {
                            e.stopPropagation();
                            if (confirm('Unlink this Player Character from the current chat?')) {
                                try {
                                    await pcEditor.unlink();
                                    if (typeof refreshAgentManifestNow === 'function') await refreshAgentManifestNow();
                                } catch (error) { toastr.error(error.message, 'Player Card not unlinked'); }
                            }
                        });
                    }

                    list.appendChild(pcDiv);
                }

                const forceFullRefresh = source === 'manual-button'
                    || source === 'layout-toggle'
                    || source === 'rollback'
                    || source === 'redo';
                const loadingDiv = document.createElement('div');
                loadingDiv.id = 'rt-agent-manifest-loading';
                loadingDiv.style.cssText = 'text-align: center; opacity: 0.5; font-size: 0.769em; padding: 10px;';
                loadingDiv.innerHTML = 'Loading...';
                list.appendChild(loadingDiv);

                // ── DECOUPLED LOREBOOK RENDER ──
                // Let the browser paint the PC card and "Loading..." immediately.
                const lorebookRenderTask = async () => {
                    try {
                        if (!isCurrent() || gen !== _manifestRenderGen) return;
                        const manifest = hasCampaign ? await getLorebookManifest(!forceFullRefresh) : [];

                        if (!isCurrent() || gen !== _manifestRenderGen) return;
                        const existingLoading = list.querySelector('#rt-agent-manifest-loading');
                        if (existingLoading) existingLoading.remove();

                        const displayGroups = groupLorebookManifest(manifest, {
                            prefix,
                            ensureNpcs: hasCampaign,
                            ensureLocations: Boolean(hasCampaign && dungeonRealityEnabled),
                        });

                        // list.innerHTML = ''; // DO NOT CLEAR! This wipes the instantly-rendered PC card!

                        if (!hasCampaign) {
                            if (!isCurrent() || gen !== _manifestRenderGen) return;
                            const msg = document.createElement('div');
                            msg.style.cssText = 'text-align: center; opacity: 0.5; font-size: 0.769em; padding: 10px;';
                            msg.textContent = 'Open a chat to see its campaign records.';
                            list.appendChild(msg);
                            return;
                        }

                        for (const { key: groupKey, bookName, displayName, items } of displayGroups) {
                            if (!isCurrent() || gen !== _manifestRenderGen) return;

                            const activeCount = items.filter(i => i.is_active).length;
                            const totalTokens = items.reduce((sum, item) => sum + Math.round((item.content || '').length / 4), 0);
                            const isOpen = _manifestOpenFolders.has(groupKey);

                            // ── Detect NPC books ──
                            const layoutS = readStateComponent('global-config', { fields: ['npcPortraits', 'locationImages'] }).value;
                            const isNpcBook = groupKey === 'stock:NPCs';
                            const useNpcCardView = isNpcBook && layoutS.npcPortraits !== false;

                            const isLocBook = groupKey === 'stock:Locations';
                            const useLocImageView = isLocBook && !!layoutS.locationImages;

                            const isWorldBook = groupKey === 'stock:World';

                            const folder = document.createElement('div');
                            folder.style.cssText = 'flex-shrink: 0; margin-bottom: 2px;';

                            const folderHdr = document.createElement('div');
                            folderHdr.className = 'rt-agent-folder-hdr';
                            folderHdr.style.cssText = 'display:flex; align-items:center; gap:6px; padding:5px 6px; cursor:pointer; border-radius:4px;';
                            if (useNpcCardView) folderHdr.classList.add('rt-npc-folder-hdr');
                            if (useLocImageView) folderHdr.classList.add('rt-loc-folder-hdr');
                            folderHdr.innerHTML = `
                            ${useNpcCardView ? '<span class="rt-npc-folder-icon">👤</span>' : ''}
                            ${useLocImageView ? '<span class="rt-loc-folder-icon">🗺️</span>' : ''}
                            ${isWorldBook ? '<span class="rt-world-folder-icon">🌍</span>' : ''}
                            <span class="rt-mf-icon" style="font-size:9px; opacity:0.5; width:10px; flex-shrink:0; font-family:monospace;">${isOpen ? '▼' : '▶'}</span>
                            <span style="font-weight:bold; font-size:11px; flex:1; color:var(--rt-text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(displayName)}</span>
                            <span style="font-size:9px; opacity:0.45; color:var(--rt-text-muted); flex-shrink:0;">${activeCount}/${items.length} (${totalTokens}t)</span>
                            ${isNpcBook ? '<button type="button" class="rt-npc-manager-btn" title="NPC/PC Manager — library, add to story, import/export"><i class="fa-solid fa-users-gear"></i> NPC/PC Manager</button>' : ''}
                            ${isNpcBook ? '<button class="rt-npc-settings-btn" title="NPC and PC Card Settings" style="background:none;border:none;cursor:pointer;font-size:11px;opacity:0.5;padding:0;margin:0;width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;color:var(--rt-text-muted);flex-shrink:0;line-height:1;" onclick="event.stopPropagation()">⚙️</button>' : ''}
                            ${isLocBook ? '<button type="button" class="rt-loc-maps-guide-btn" title="Learn how Persistent Maps work"><i class="fa-solid fa-circle-info"></i> Maps Guide</button>' : ''}
                            ${isLocBook && dungeonRealityEnabled ? '<button type="button" class="rt-loc-add-mapped-btn" title="Map the current location or a location you name"><i class="fa-solid fa-plus"></i> Add Mapped Location</button>' : ''}
                            ${isLocBook ? '<button class="rt-loc-settings-btn" title="Location Settings" style="background:none;border:none;cursor:pointer;font-size:11px;opacity:0.5;padding:0;margin:0;width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;color:var(--rt-text-muted);flex-shrink:0;line-height:1;" onclick="event.stopPropagation()">⚙️</button>' : ''}
                        `;

                            const folderBody = document.createElement('div');
                            folderBody.style.cssText = `display:${isOpen ? 'flex' : 'none'}; flex-direction:column; ${useNpcCardView ? 'padding:4px 0;' : 'border-left:1px solid rgba(255,255,255,0.07); margin-left:10px; padding-left:6px;'} gap:${useNpcCardView ? '4' : '1'}px; padding-top:3px; padding-bottom:3px;`;

                            folderHdr.addEventListener('click', () => {
                                const opening = folderBody.style.display === 'none';
                                folderBody.style.display = opening ? 'flex' : 'none';
                                folderHdr.querySelector('.rt-mf-icon').textContent = opening ? '▼' : '▶';
                                if (opening) _manifestOpenFolders.add(groupKey);
                                else _manifestOpenFolders.delete(groupKey);
                            });

                            // NPC/PC Manager + settings gear
                            if (isNpcBook) {
                                const managerBtn = folderHdr.querySelector('.rt-npc-manager-btn');
                                if (managerBtn) {
                                    managerBtn.addEventListener('click', (e) => {
                                        e.stopPropagation();
                                        openNpcCreatorDialog(items.length ? bookName : null, prefix);
                                    });
                                }
                                const settingsBtn = folderHdr.querySelector('.rt-npc-settings-btn');
                                if (settingsBtn) settingsBtn.addEventListener('click', async e => {
                                    e.stopPropagation(); if (settingsBtn.disabled) return; settingsBtn.disabled = true;
                                    try { await showNpcCardSettings({ editNpcSections: openNpcSectionEditor, editPcSections: openPcSectionEditor,
                                        onSaved: async () => { refreshNativeAgentConfiguration(); renderAgentModules(); await refreshLorebookAgentViewsNow({ forceLayoutRefresh: true }); } }); }
                                    catch (error) { toastr.error(error.message, 'NPC/card settings were not saved'); }
                                    finally { settingsBtn.disabled = false; }
                                });
                            }

                            // Location settings gear button handler
                            if (isLocBook) {
                                const mapsGuideBtn = folderHdr.querySelector('.rt-loc-maps-guide-btn');
                                if (mapsGuideBtn) {
                                    mapsGuideBtn.addEventListener('click', async (e) => {
                                        e.stopPropagation();
                                        await openMapsGuide();
                                    });
                                }
                                const addMappedBtn = folderHdr.querySelector('.rt-loc-add-mapped-btn');
                                if (addMappedBtn) {
                                    addMappedBtn.addEventListener('click', async (e) => {
                                        e.stopPropagation();
                                        addMappedBtn.disabled = true;
                                        try {
                                            const choice = await promptAndCreateMappedLocation({
                                                 listMappedEvolutionSites,
                                                 escapeHtml,
                                                 lookbackDefault: readStateComponent('global-config', { fields: ['mapArchitectLookback'] }).value.mapArchitectLookback,
                                            });
                                            if (choice?.cancelled) return;
                                            if (choice?.ok) {
                                                await refreshManifest();
                                            } else {
                                                toastr.error(choice?.error || 'Could not create that mapped location.', 'Persistent Maps');
                                            }
                                        } finally {
                                            addMappedBtn.disabled = false;
                                        }
                                    });
                                }
                                const locSettingsBtn = folderHdr.querySelector('.rt-loc-settings-btn');
                                if (locSettingsBtn) {
                                    locSettingsBtn.addEventListener('click', async (e) => {
                                        e.stopPropagation();
                                        if (locSettingsBtn.disabled) return;
                                        locSettingsBtn.disabled = true;
                                        try { await showLocationDisplaySettings({ onSaved: () => refreshLorebookAgentViewsNow({ forceLayoutRefresh: true }) }); }
                                        catch (error) { toastr.error(error.message, 'Location settings were not saved'); }
                                        finally { locSettingsBtn.disabled = false; }
                                    });
                                }
                            }

                            // ════════════════════════════════════════════════════════════
                            //  NPC HELPERS (shared by card grid + compact list)
                            // ════════════════════════════════════════════════════════════
                            /** @type {((entryId: string) => { friendship: number, affection: number })|null} */
                            let parseRelationship = null;
                            /** @type {((entryId: string) => string)|null} */
                            let renderCompactRelStats = null;
                            /** @type {((value: number, type: string, entryId: string) => string)|null} */
                            let renderRelBar = null;
                            /** @type {((content: string) => string)|null} */
                            let getNpcDescription = null;

                            if (isNpcBook) {

                                // Helper: parse relationship values — read from code-owned settings, not entry text
                                parseRelationship = readNpcRelationship;

                                // Helper: render a dual-direction bar (always renders, even at 0)
                                renderRelBar = (value, type, entryId) => {
                                    const relMax = getNpcRelationshipMax(readNpcRelationshipView());
                                    const clamped = clampRelationshipValue(value, relMax);
                                    const pct = relationshipBarPct(clamped, relMax);
                                    const icon = type === 'friendship' ? '🤝' : '💗';
                                    const isPositive = clamped >= 0;
                                    const fillClass = isPositive
                                        ? `${type}-pos positive`
                                        : `${type}-neg negative`;
                                    const valClass = type === 'friendship'
                                        ? (clamped > 0 ? 'val-positive' : clamped < 0 ? 'val-negative' : 'val-zero')
                                        : (clamped > 0 ? 'val-affection-positive' : clamped < 0 ? 'val-affection-negative' : 'val-zero');
                                    const badgeHtml = '';
                                    return `<div class="rt-npc-bar-row">
                                <span class="rt-npc-bar-icon">${icon}</span>
                                <div class="rt-npc-bar-track">
                                    <div class="rt-npc-bar-center-marker"></div>
                                    <div class="rt-npc-bar-fill ${fillClass}" style="width:${pct}%;"></div>
                                </div>
                                <span class="rt-npc-bar-value ${valClass}">${clamped > 0 ? '+' : ''}${clamped}${badgeHtml}</span>
                            </div>`;
                                };

                                /** Compact friendship/affection labels for the tree list view. */
                                renderCompactRelStats = (entryId) => {
                                    if (!readNpcRelationshipView().npcRelationshipBars) return '';
                                    const rel = parseRelationship(entryId);
                                    const fmtVal = (val, type) => {
                                        const relMax = getNpcRelationshipMax(readNpcRelationshipView());
                                        const clamped = clampRelationshipValue(val, relMax);
                                        const icon = type === 'friendship' ? '🤝' : '💗';
                                        let color = 'rgba(255,255,255,0.45)';
                                        if (type === 'friendship') {
                                            color = clamped > 0 ? '#4ade80' : clamped < 0 ? '#ef4444' : 'rgba(255,255,255,0.45)';
                                        } else {
                                            color = clamped > 0 ? '#f472b6' : clamped < 0 ? '#a855f7' : 'rgba(255,255,255,0.45)';
                                        }
                                        const label = type === 'friendship' ? 'Friendship' : 'Affection';
                                        return `<span class="rt-agent-entry-rel-${type}" style="font-size:9px;font-family:monospace;color:${color};" title="${label}">${icon}${clamped > 0 ? '+' : ''}${clamped}</span>`;
                                    };
                                    return `<span class="rt-agent-entry-rel-stats" data-entry-id="${escapeHtml(entryId)}" style="display:inline-flex;align-items:center;gap:5px;margin-left:6px;flex-shrink:0;">${fmtVal(rel.friendship, 'friendship')}${fmtVal(rel.affection, 'affection')}</span>`;
                                };

                                // Helper: get brief synopsis for the card (Species+Body, legacy Appearance, or first text)
                                getNpcDescription = getCardAppearanceSynopsis;



                            }

                            // ════════════════════════════════════════════════════════════
                            //  LOCATION HELPERS (tree view + detail popup)
                            // ════════════════════════════════════════════════════════════
                            /** @type {((node: any) => string)|null} */
                            let getLocationPathFromNode = null;

                            if (isLocBook) {
                                getLocationPathFromNode = (node) => {
                                    const parts = [];
                                    let curr = node;
                                    while (curr && curr.name) {
                                        parts.unshift(curr.name);
                                        curr = curr.parent;
                                    }
                                    return buildLocationPath(parts);
                                };
                            }

                            // ════════════════════════════════════════════════════════════
                            //  NPC CARD GRID RENDERING
                            // ════════════════════════════════════════════════════════════
                            if (useNpcCardView) {

                                const npcGrid = document.createElement('div');
                                npcGrid.className = 'rt-npc-card-grid';

                                for (const item of items) {
                                    const rel = parseRelationship ? parseRelationship(item.id) : { friendship: 0, affection: 0 };
                                    const desc = getNpcDescription ? getNpcDescription(item.renderedCore || item.content) : '';
                                    const portraitSrc = lookupCustomPortraitSrc(readVisualState(), item.label, undefined, item.id);
                                    const isDirty = manifestDrafts.has(item);

                                    const card = document.createElement('div');
                                    card.className = 'rt-npc-card';
                                    card.dataset.entryId = item.id;

                                    // Portrait area
                                    const portraitHtml = portraitSrc
                                        ? `<img src="${escapeHtml(portraitSrc)}" alt="${escapeHtml(item.label)}">`
                                        : `<div class="rt-npc-portrait-placeholder">👤</div>`;

                                    const isPinned = !!item.is_pinned;
                                    const statusBadgeClass = isPinned ? 'active' : (item.is_active ? 'active' : 'inactive');
                                    const statusBadgeText = isPinned
                                        ? '📌 Pinned'
                                        : (item.is_active ? '● Active' : '○ Inactive');
                                    const statusBadgeStyle = isPinned
                                        ? ' style="color:#34a853;border-color:rgba(52,168,83,0.45);"'
                                        : '';

                                    card.innerHTML = `
                                <div class="rt-npc-portrait-wrap">
                                    ${portraitHtml}
                                    <div class="rt-npc-portrait-gen-overlay" title="${portraitSrc ? 'Manage portrait' : 'Generate portrait'}">${portraitSrc ? '⚙️' : '🎨'}</div>
                                </div>
                                <div class="rt-npc-info">
                                    <div class="rt-npc-name">${escapeHtml(item.label)}${isDirty ? ' <span style="color:#ffa500; font-size:8px;" title="Unsaved edits">●</span>' : ''}</div>
                                    <div class="rt-npc-desc">${escapeHtml(desc)}</div>
                                    <span class="rt-npc-status-badge ${statusBadgeClass}"${statusBadgeStyle}>${statusBadgeText}</span>
                                    ${s.npcRelationshipBars && renderRelBar ? `<div class="rt-npc-bars">
                                        ${renderRelBar(rel.friendship, 'friendship', item.id)}
                                        ${renderRelBar(rel.affection, 'affection', item.id)}
                                    </div>${renderRelTierRow(rel.friendship, rel.affection, getNpcRelationshipMax(s))}` : ''}
                                    <div class="rt-npc-actions">
                                        <button class="rt-npc-action-btn rt-npc-view" data-id="${item.id}" title="View NPC card"><i class="fa-solid fa-address-card"></i> Full NPC Card</button>
                                        <button class="rt-npc-action-btn rt-npc-library" data-id="${item.id}" title="Save to NPC Library"><i class="fa-solid fa-bookmark"></i></button>
                                        <button class="rt-npc-action-btn rt-npc-pin" data-id="${item.id}" title="${isPinned ? 'Pinned — always active for the Lorebook Agent' : 'Pin — keep this entry permanently active'}" style="${isPinned ? 'color:#34a853;' : ''}"><i class="fa-solid fa-thumbtack"></i></button>
                                        <button class="rt-npc-action-btn rt-npc-edit" data-id="${item.id}" title="Edit entry"><i class="fa-solid fa-pen-to-square"></i></button>
                                        <button class="rt-npc-action-btn rt-npc-clean" data-id="${item.id}" title="Cleanup entry"><i class="fa-solid fa-broom"></i></button>
                                        <button class="rt-npc-action-btn rt-npc-delete" data-id="${item.id}" title="Delete entry"><i class="fa-solid fa-trash"></i></button>
                                    </div>
                                </div>
                            `;

                                    // Entry body (edit pane) — built lazily on first expand to keep manifest snappy
                                    let entryBody = null;
                                    const dirtySnap = isDirty ? manifestDrafts.get(item) : null;
                                    const ensureEntryBody = () => {
                                        if (entryBody) return entryBody;
                                        const fakeHdr = document.createElement('div');
                                        entryBody = buildEntryBody(item, fakeHdr, {
                                            stale: !!isDirty,
                                            dirty: dirtySnap || null,
                                            isNpcEntry: true,
                                        });
                                        entryBody.classList.add('rt-npc-card-entry');
                                        entryBody.style.display = 'none';
                                        entryBody.style.marginTop = '6px';
                                        entryBody.style.borderTop = '1px solid rgba(212, 169, 64, 0.1)';
                                        entryBody.style.paddingTop = '6px';
                                        card.appendChild(entryBody);
                                        return entryBody;
                                    };

                                    if (_openEntries.has(item.id)) {
                                        ensureEntryBody().style.display = 'flex';
                                        card.classList.add('open');
                                    }

                                    // Click card body → toggle inline view
                                    card.addEventListener('click', (e) => {
                                        if (/** @type {HTMLElement} */ (e.target).closest('.rt-npc-portrait-wrap, .rt-npc-portrait-gen-overlay, .rt-npc-action-btn, .rt-npc-view, .rt-npc-library, .rt-npc-edit, .rt-npc-clean, .rt-npc-delete, textarea, input, button, select')) return;
                                        const body = ensureEntryBody();
                                        const opening = body.style.display === 'none';
                                        body.style.display = opening ? 'flex' : 'none';
                                        if (opening) {
                                            _openEntries.add(item.id);
                                            card.classList.add('open');
                                        } else {
                                            _openEntries.delete(item.id);
                                            card.classList.remove('open');
                                        }
                                    });


                                    // Portrait click/generate overlay handlers
                                    const portraitWrap = card.querySelector('.rt-npc-portrait-wrap');
                                    if (portraitWrap) {
                                        portraitWrap.addEventListener('click', async (e) => {
                                            e.stopPropagation();
                                            const refreshBoth = () => {
                                                if (typeof refreshManifest === 'function') refreshManifest();
                                                if (typeof refreshRenderedView === 'function') refreshRenderedView();
                                            };
                                            await showPortraitSettingsMenu(item.label, refreshBoth, item.content || '', { entryId: item.id });
                                        });
                                    }

                                    // Action button handlers
                                    const viewBtn = card.querySelector('.rt-npc-view');
                                    if (viewBtn) viewBtn.addEventListener('click', (e) => {
                                        e.stopPropagation();
                                        showNpcDetail(item, parseRelationship(item.id));
                                    });

                                    const libBtn = card.querySelector('.rt-npc-library');
                                    if (libBtn) libBtn.addEventListener('click', async (e) => {
                                        e.stopPropagation();
                                        await saveCampaignNpcToLibrary(item);
                                    });

                                    const editBtn = card.querySelector('.rt-npc-edit');
                                    if (editBtn) editBtn.addEventListener('click', (e) => {
                                        e.stopPropagation();
                                        const body = ensureEntryBody();
                                        // Always open the entry body
                                        body.style.display = 'flex';
                                        _openEntries.add(item.id);
                                        card.classList.add('open');
                                        // Trigger the internal edit mode (switch from readPane to editPane)
                                        const internalEditBtn = body.querySelector('.rt-agent-entry-edit');
                                        if (internalEditBtn) {
                                            internalEditBtn.click();
                                        } else {
                                            // Fallback: directly toggle panes if no internal button
                                            const readPane = body.querySelector('.rt-agent-manifest-read');
                                            const editPane = body.querySelector('.rt-agent-manifest-edit');
                                            if (readPane) readPane.style.display = 'none';
                                            if (editPane) editPane.style.display = 'flex';
                                        }
                                    });

                                    const cleanBtn = card.querySelector('.rt-npc-clean');
                                    if (cleanBtn) cleanBtn.addEventListener('click', async (e) => {
                                        e.stopPropagation();
                                        if (isRouterRunning()) { toastr['warning']('Agent is busy.'); return; }
                                        const result = await captureLorebookTask().run({ mode: 'cleanup', entryIds: [item.id] });
                                        if (result.success) await refreshManifest();
                                    });

                                    const pinBtn = card.querySelector('.rt-npc-pin');
                                    if (pinBtn) pinBtn.addEventListener('click', async (e) => {
                                        e.stopPropagation();
                                        await toggleManifestPin(pinBtn, item);
                                    });

                                    const delBtn = card.querySelector('.rt-npc-delete');
                                    if (delBtn) delBtn.addEventListener('click', async (e) => {
                                        e.stopPropagation();
                                        if (confirm(`Delete NPC "${item.label}"?`)) {
                                            await entryActions.remove(delBtn, item, { onCommitted: () => {
                                                manifestDrafts.delete(item);
                                                _openEntries.delete(item.id);
                                            } });
                                        }
                                    });

                                    // Portrait drag-and-drop
                                    if (portraitWrap) {
                                        portraitWrap.addEventListener('dragover', (e) => { e.preventDefault(); portraitWrap.style.borderColor = '#d4a940'; });
                                        portraitWrap.addEventListener('dragleave', () => { portraitWrap.style.borderColor = ''; });
                                        portraitWrap.addEventListener('drop', async (e) => {
                                            e.preventDefault();
                                            portraitWrap.style.borderColor = '';
                                            const file = e.dataTransfer?.files?.[0];
                                            if (!file || !file.type.startsWith('image/')) return;
                                            try {
                                                const dataUrl = await fileToDataUrl(file);
                                                await applyPortraitData(item.label, dataUrl);
                                                toastr['success'](`Portrait applied for ${item.label}`, 'NPC Portrait');
                                                await refreshManifest();
                                                refreshRenderedView();
                                            } catch (err) {
                                                toastr['error']('Failed to apply portrait.', 'NPC Portrait');
                                            }
                                        });
                                    }

                                    npcGrid.appendChild(card);
                                }

                                folderBody.appendChild(npcGrid);
                            }

                            // ════════════════════════════════════════════════════════════
                            //  DEFAULT TREE RENDERING (compact view — non-NPC books, or NPCs with portraits off)
                            // ════════════════════════════════════════════════════════════
                            if (!useNpcCardView) {

                                // Define TreeNode class locally
                                class TreeNode {
                                    constructor(name, item = null) {
                                        this.name = name;
                                        this.item = item;
                                        /** @type {Map<string, TreeNode>} */
                                        this.children = new Map();
                                        /** @type {TreeNode|null} */
                                        this.parent = null;
                                    }
                                }


                                const getNodePath = (node, bookName) => {
                                    const parts = [];
                                    let curr = node;
                                    while (curr && curr.name) {
                                        parts.unshift(curr.name);
                                        curr = curr.parent;
                                    }
                                    return bookName + '::' + parts.join('::');
                                };

                                const getEntryParts = (item) => {
                                    const bookNameLower = (item.book || '').toLowerCase();
                                    const isEventsBook = bookNameLower.includes('events') || bookNameLower.includes('event');

                                    if (isEventsBook) {
                                        // Check for DD/MM/YY
                                        const dateRegex = /\[([^\]]*\b(\d{1,2})\/(\d{1,2})\/(\d+)\b[^\]]*)\](.*)/i;
                                        const dateMatch = item.label.match(dateRegex);
                                        if (dateMatch) {
                                            const dd = dateMatch[2].padStart(2, '0');
                                            const mm = dateMatch[3].padStart(2, '0');
                                            let yy = dateMatch[4];
                                            if (yy.length === 2) yy = '20' + yy;
                                            if (yy.length < 4) yy = yy.padStart(4, '0');
                                            const dateStr = `${dd}/${mm}/${yy}`;
                                            let bracketContent = dateMatch[1]
                                                .replace(new RegExp(`(?:,\\s*)?${dateMatch[2]}\\/${dateMatch[3]}\\/${dateMatch[4]}(?:\\s*,)?`, 'i'), '')
                                                .trim();
                                            const title = dateMatch[5].trim();
                                            const cleanLabel = bracketContent ? `[${bracketContent}] ${title}` : title;
                                            return [dateStr, cleanLabel];
                                        }

                                        // Check for "[10:40 AM, Day 2] The Uprising" or similar patterns containing Day/D and numbers
                                        const dayRegex = /\[([^\]]*(?:Day|D)\s*(\d+)[^\]]*)\](.*)/i;
                                        const match = item.label.match(dayRegex);
                                        if (match) {
                                            const dayStr = `Day ${match[2]}`;
                                            let bracketContent = match[1]
                                                .replace(new RegExp(`(?:,\\s*)?(?:Day|D)\\s*${match[2]}(?:\\s*,)?`, 'i'), '')
                                                .trim();
                                            const title = match[3].trim();
                                            const cleanLabel = bracketContent ? `[${bracketContent}] ${title}` : title;
                                            return [dayStr, cleanLabel];
                                        }
                                    }

                                    // Tree hierarchy comes from derived server path when present, else breadcrumb text.
                                    return String(item.path || item.label || '').split('::').map(p => p.trim()).filter(Boolean);
                                };

                                const compareNodeKeys = (a, b, bookName) => {
                                    const bookNameLower = (bookName || '').toLowerCase();
                                    const isEventsBook = bookNameLower.includes('events') || bookNameLower.includes('event');
                                    if (isEventsBook) {
                                        // Check if keys start with "Day X"
                                        const aDayMatch = a.match(/^Day\s+(\d+)/i);
                                        const bDayMatch = b.match(/^Day\s+(\d+)/i);
                                        if (aDayMatch && bDayMatch) {
                                            return parseInt(aDayMatch[1], 10) - parseInt(bDayMatch[1], 10);
                                        }
                                        if (aDayMatch) return -1;
                                        if (bDayMatch) return 1;

                                        // Check if keys start with DD/MM/YY
                                        const aDateMatch = a.match(/^(\d{1,2})\/(\d{1,2})\/(\d+)$/);
                                        const bDateMatch = b.match(/^(\d{1,2})\/(\d{1,2})\/(\d+)$/);
                                        if (aDateMatch && bDateMatch) {
                                            const aD = parseInt(aDateMatch[1], 10);
                                            const aM = parseInt(aDateMatch[2], 10);
                                            let aY = parseInt(aDateMatch[3], 10);
                                            if (aY < 100) aY += 2000;
                                            const bD = parseInt(bDateMatch[1], 10);
                                            const bM = parseInt(bDateMatch[2], 10);
                                            let bY = parseInt(bDateMatch[3], 10);
                                            if (bY < 100) bY += 2000;
                                            const aTime = new Date(0, 0, 1);
                                            aTime.setFullYear(aY, aM - 1, aD);
                                            const bTime = new Date(0, 0, 1);
                                            bTime.setFullYear(bY, bM - 1, bD);
                                            return aTime.getTime() - bTime.getTime();
                                        }
                                        if (aDateMatch) return -1;
                                        if (bDateMatch) return 1;

                                        // Check if keys start with a time bracket like "[10:40 AM]"
                                        const timeRegex = /^\[(\d{1,2}):(\d{2})\s*(AM|PM)?\]/i;
                                        const aTimeMatch = a.match(timeRegex);
                                        const bTimeMatch = b.match(timeRegex);
                                        if (aTimeMatch && bTimeMatch) {
                                            let aH = parseInt(aTimeMatch[1], 10);
                                            let aM = parseInt(aTimeMatch[2], 10);
                                            if (aTimeMatch[3]) {
                                                const mer = aTimeMatch[3].toUpperCase();
                                                if (mer === 'AM' && aH === 12) aH = 0;
                                                if (mer === 'PM' && aH !== 12) aH += 12;
                                            }
                                            let bH = parseInt(bTimeMatch[1], 10);
                                            let bM = parseInt(bTimeMatch[2], 10);
                                            if (bTimeMatch[3]) {
                                                const mer = bTimeMatch[3].toUpperCase();
                                                if (mer === 'AM' && bH === 12) bH = 0;
                                                if (mer === 'PM' && bH !== 12) bH += 12;
                                            }
                                            return (aH * 60 + aM) - (bH * 60 + bM);
                                        }
                                    }

                                    // Fallback to alphabetical sort
                                    return a.localeCompare(b);
                                };

                                // Build the hierarchy tree for this lorebook
                                const rootNode = new TreeNode('');
                                for (const item of items) {
                                    const parts = getEntryParts(item);
                                    if (parts.length === 0) continue;

                                    let current = rootNode;
                                    for (let i = 0; i < parts.length; i++) {
                                        const part = parts[i];
                                        if (!current.children.has(part)) {
                                            const newNode = new TreeNode(part);
                                            newNode.parent = current;
                                            current.children.set(part, newNode);
                                        }
                                        current = current.children.get(part);
                                        if (i === parts.length - 1) {
                                            current.item = item;
                                        }
                                    }
                                }

                                // Recursive function to render a node
                                const renderNode = (node, parentElement) => {
                                    const hasChildren = node.children.size > 0;
                                    const nodePath = getNodePath(node, bookName);
                                    const isDirty = node.item ? manifestDrafts.has(node.item) : false;

                                    const entryEl = document.createElement('div');
                                    entryEl.className = 'rt-agent-entry-el';
                                    entryEl.style.cssText = 'flex-shrink:0; border-radius:3px;';

                                    const entryHdr = document.createElement('div');
                                    entryHdr.className = 'rt-agent-entry-hdr';
                                    entryHdr.style.cssText = 'display:flex; align-items:center; gap:5px; padding:3px 4px; cursor:pointer; border-radius:3px;';

                                    // Chevron toggle
                                    let chevronHtml = '';
                                    let childrenContainer = null;
                                    if (hasChildren) {
                                        const isSubOpen = _manifestOpenSubFolders.has(nodePath);
                                        chevronHtml = `<span class="rt-agent-subfolder-toggle" style="font-size:9px; opacity:0.5; width:10px; flex-shrink:0; font-family:monospace; text-align:center; cursor:pointer;">${isSubOpen ? '▼' : '▶'}</span>`;

                                        childrenContainer = document.createElement('div');
                                        childrenContainer.className = 'rt-agent-entry-children';
                                        childrenContainer.style.cssText = `display:${isSubOpen ? 'flex' : 'none'}; flex-direction:column; border-left:1px solid rgba(255,255,255,0.07); margin-left:10px; padding-left:6px; gap:1px; padding-top:2px; padding-bottom:2px;`;
                                    } else {
                                        chevronHtml = `<span style="width:10px; flex-shrink:0;"></span>`;
                                    }

                                    // Status dot
                                    const bookNameLower = (bookName || '').toLowerCase();
                                    const isEventsBook = bookNameLower.includes('events') || bookNameLower.includes('event');
                                    const isDayNode = isEventsBook && (/^Day\s+\d+$/i.test(node.name) || /^\d{1,2}\/\d{1,2}\/\d+$/.test(node.name));

                                    let statusDotHtml = '';
                                    if (node.item) {
                                        const isPinned = !!node.item.is_pinned;
                                        const statusColor = isPinned
                                            ? '#34a853'
                                            : (node.item.is_active ? 'var(--rt-accent)' : 'rgba(255,255,255,0.18)');
                                        const statusTitle = isPinned
                                            ? 'Pinned — always active'
                                            : (node.item.is_active ? 'Active (visible to agent)' : 'Inactive');
                                        statusDotHtml = `<div style="width:5px; height:5px; border-radius:50%; background:${statusColor}; flex-shrink:0;" title="${statusTitle}"></div>`;
                                    } else if (!isDayNode) {
                                        statusDotHtml = `<div style="width:5px; height:5px; border-radius:50%; border:1px dashed rgba(255,255,255,0.25); box-sizing:border-box; flex-shrink:0;" title="Virtual parent placeholder (entry not created yet)"></div>`;
                                    }

                                    // Label style
                                    let labelStyle = '';
                                    if (node.item) {
                                        labelStyle = 'flex:1; font-size:10px; color:var(--rt-text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;';
                                    } else if (isDayNode) {
                                        labelStyle = 'flex:1; font-size:10px; color:var(--rt-text); font-weight:bold; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;';
                                    } else {
                                        labelStyle = 'flex:1; font-size:10px; color:var(--rt-text-muted); font-style:italic; opacity:0.6; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;';
                                    }

                                    // Tokens and action buttons
                                    let tokensHtml = '';
                                    let dungeonMapBadgeHtml = '';
                                    let cleanHtml = '';
                                    let viewNpcHtml = '';
                                    let viewLocHtml = '';
                                    let locThumbHtml = '';
                                    let relStatsHtml = '';
                                    let pinHtml = '';
                                    let editHtml = '';
                                    let deleteHtml = '';
                                    let locFullPath = '';

                                    const isWorldBook = bookNameLower.endsWith('_world') || bookNameLower === 'world';

                                    if (node.item) {
                                        const visibleText = [node.item.renderedCore || '', stripDungeonMapSection(node.item.content || '')].filter(Boolean).join('\n\n');
                                        const entryTokens = Math.round(visibleText.length / 4);
                                        tokensHtml = `<span style="font-size:8px; opacity:0.5; color:var(--rt-text-muted); margin-right:5px; flex-shrink:0; background:rgba(255,255,255,0.06); padding:1px 4px; border-radius:4px;" title="Estimated tokens">${entryTokens}t</span>`;
                                        if (isNpcBook) {
                                            viewNpcHtml = `<button class="rt-agent-entry-view-npc" data-id="${node.item.id}" style="background:rgba(212,169,64,0.12); border:1px solid rgba(212,169,64,0.35); border-radius:3px; color:#d4a940; cursor:pointer; font-size:10px; padding:1px 5px; flex-shrink:0; line-height:1.2;" title="View NPC CORE card"><i class="fa-solid fa-address-card"></i></button>`;
                                            viewNpcHtml += `<button class="rt-agent-entry-save-npc" data-id="${node.item.id}" style="background:none; border:none; color:var(--rt-text-muted); cursor:pointer; font-size:9px; padding:1px 3px; flex-shrink:0;" title="Save to NPC Library"><i class="fa-solid fa-bookmark"></i></button>`;
                                            if (s.npcRelationshipBars && renderCompactRelStats) {
                                                relStatsHtml = renderCompactRelStats(node.item.id);
                                            }
                                        }
                                        if (getLocationPathFromNode) {
                                            locFullPath = getLocationPathFromNode(node);
                                            if (useLocImageView) {
                                                const imageMeta = resolveLocationImageWithMeta(locFullPath, node.item.id);
                                                const thumbInner = imageMeta.src
                                                    ? `<img src="${escapeHtml(imageMeta.src)}" alt="">`
                                                    : `<span class="rt-loc-thumb-placeholder">🗺️</span>`;
                                                locThumbHtml = `<div class="rt-loc-thumb-wrap" title="${imageMeta.src ? 'Manage location image' : 'Set location image'}">${thumbInner}</div>`;
                                            }
                                            viewLocHtml = `<button class="rt-agent-entry-view-loc" data-id="${node.item.id}" style="background:rgba(94,184,212,0.12); border:1px solid rgba(94,184,212,0.35); border-radius:3px; color:#5eb8d4; cursor:pointer; font-size:10px; padding:1px 5px; flex-shrink:0; line-height:1.2;" title="View location detail"><i class="fa-solid fa-map"></i></button>`;
                                        }
                                        cleanHtml = !isWorldBook ? `<button class="rt-agent-entry-clean" data-id="${node.item.id}" style="background:none; border:none; color:#e67e22; cursor:pointer; font-size:9px; padding:1px 3px; flex-shrink:0;" title="Run targeted cleanup for this entry"><i class="fa-solid fa-broom"></i></button>` : '';
                                        const isPinned = !!node.item.is_pinned;
                                        pinHtml = `<button class="rt-agent-entry-pin" data-id="${node.item.id}" style="background:none; border:none; color:${isPinned ? '#34a853' : 'var(--rt-text-muted)'}; cursor:pointer; font-size:9px; padding:1px 3px; flex-shrink:0; ${isPinned ? 'opacity:1;' : 'opacity:0.55;'}" title="${isPinned ? 'Pinned — always active for the Lorebook Agent' : 'Pin — keep this entry permanently active'}"><i class="fa-solid fa-thumbtack"></i></button>`;
                                        editHtml = `<button class="rt-agent-entry-edit" data-id="${node.item.id}" style="background:none; border:none; color:var(--rt-accent); cursor:pointer; font-size:9px; padding:1px 3px; flex-shrink:0;" title="Edit this lore entry"><i class="fa-solid fa-pen-to-square"></i></button>`;
                                        deleteHtml = `<button class="rt-agent-entry-delete" data-id="${node.item.id}" style="background:none; border:none; color:var(--rt-text-muted); cursor:pointer; font-size:9px; padding:1px 3px; flex-shrink:0;" title="Delete entry"><i class="fa-solid fa-trash"></i></button>`;
                                    }

                                    if (dungeonRealityEnabled && isLocBook) {
                                        const isLocationRoot = !(node.parent && node.parent.name);
                                        if (node.item?.has_dungeon_map) {
                                            dungeonMapBadgeHtml = `<span class="rt-dungeon-map-actions"><button class="rt-dungeon-map-badge" type="button" title="View private dungeon map (alpha) attached to this root Location"><i class="fa-solid fa-map-location-dot"></i> MAP</button><button class="rt-dungeon-map-delete" type="button" title="Remove the private map from this Location (keeps CORE)"><i class="fa-solid fa-xmark"></i></button></span>`;
                                        } else if (isLocationRoot) {
                                            dungeonMapBadgeHtml = `<span class="rt-dungeon-map-actions"><button class="rt-dungeon-map-create" type="button" title="Create a private map for this location root"><i class="fa-solid fa-plus"></i> MAP</button></span>`;
                                        }
                                    }

                                    entryHdr.innerHTML = `
                            ${chevronHtml}
                            ${locThumbHtml}
                            ${viewNpcHtml}
                            ${viewLocHtml}
                            ${statusDotHtml}
                            <span class="rt-agent-entry-label-span" style="${labelStyle}">${escapeHtml(node.name)}${isDirty ? ' <span style="color:#ffa500; font-size:8px;" title="Unsaved edits">●</span>' : ''}</span>
                            ${relStatsHtml}
                            ${dungeonMapBadgeHtml}
                            ${tokensHtml}
                            ${pinHtml}
                            ${editHtml}
                            ${cleanHtml}
                            ${deleteHtml}
                        `;

                                    const viewNpcBtn = entryHdr.querySelector('.rt-agent-entry-view-npc');
                                    if (viewNpcBtn && node.item && showNpcDetail && parseRelationship) {
                                        viewNpcBtn.addEventListener('click', (e) => {
                                            e.stopPropagation();
                                            showNpcDetail(node.item, parseRelationship(node.item.id));
                                        });
                                    }

                                    const saveNpcBtn = entryHdr.querySelector('.rt-agent-entry-save-npc');
                                    if (saveNpcBtn && node.item) {
                                        saveNpcBtn.addEventListener('click', async (e) => {
                                            e.stopPropagation();
                                            await saveCampaignNpcToLibrary(node.item);
                                        });
                                    }

                                    const viewLocBtn = entryHdr.querySelector('.rt-agent-entry-view-loc');
                                    if (viewLocBtn && node.item && showLocationDetail && locFullPath) {
                                        viewLocBtn.addEventListener('click', (e) => {
                                            e.stopPropagation();
                                            showLocationDetail(node.item, locFullPath);
                                        });
                                    }

                                    const dungeonMapBtn = entryHdr.querySelector('.rt-dungeon-map-badge');
                                    if (dungeonMapBtn && node.item) {
                                        dungeonMapBtn.addEventListener('click', async (e) => {
                                            e.stopPropagation();
                                            await openDungeonMapPopup(node.item);
                                        });
                                    }

                                    const dungeonMapDeleteBtn = entryHdr.querySelector('.rt-dungeon-map-delete');
                                    if (dungeonMapDeleteBtn && node.item) {
                                        dungeonMapDeleteBtn.addEventListener('click', async (e) => {
                                            e.stopPropagation();
                                            const label = node.item.label || node.name;
                                            if (!confirm(`Remove the private map from "${label}"?\n\nThe Location entry and CORE stay. Map Evolution history for this site is cleared.`)) return;
                                            const result = await deleteDungeonMapFromLocationEntry(node.item.id);
                                            if (result?.ok) {
                                                await refreshManifest();
                                                toastr.success(`Removed the map from "${label}".`, 'Lorebook Agent');
                                            } else {
                                                toastr.error(result?.error || 'Could not remove that map.', 'Lorebook Agent');
                                            }
                                        });
                                    }

                                    const dungeonMapCreateBtn = entryHdr.querySelector('.rt-dungeon-map-create');
                                    if (dungeonMapCreateBtn) {
                                        dungeonMapCreateBtn.addEventListener('click', async (e) => {
                                            e.stopPropagation();
                                            const siteRoot = String(node.name || '').trim();
                                            if (!siteRoot) return;
                                            dungeonMapCreateBtn.disabled = true;
                                            try {
                                                const choice = await promptAndRunLorebookAgentMap(
                                                    siteRoot,
                                                    node.item?.content || '',
                                                    escapeHtml,
                                                    {
                                                        siteId: node.item.id,
                                                        listMappedEvolutionSites,
                                                        lookbackDefault: readStateComponent('global-config', { fields: ['mapArchitectLookback'] }).value.mapArchitectLookback,
                                                    },
                                                );
                                                if (choice?.cancelled) return;
                                                if (choice?.ok) {
                                                    await refreshManifest();
                                                } else {
                                                    toastr.error(choice?.error || 'Could not create that map.', 'Persistent Maps');
                                                }
                                            } finally {
                                                dungeonMapCreateBtn.disabled = false;
                                            }
                                        });
                                    }

                                    const locThumbWrap = entryHdr.querySelector('.rt-loc-thumb-wrap');
                                    if (locThumbWrap && node.item && locFullPath) {
                                        locThumbWrap.addEventListener('click', async (e) => {
                                            e.stopPropagation();
                                            await showLocationImageSettingsMenu(locFullPath, () => refreshManifest(), stripDungeonMapSection(node.item.content || ''), { entryId: node.item.id });
                                        });
                                        locThumbWrap.addEventListener('dragover', (ev) => { ev.preventDefault(); locThumbWrap.classList.add('rt-loc-thumb-drag'); });
                                        locThumbWrap.addEventListener('dragleave', () => { locThumbWrap.classList.remove('rt-loc-thumb-drag'); });
                                        locThumbWrap.addEventListener('drop', async (ev) => {
                                            ev.preventDefault();
                                            ev.stopPropagation();
                                            locThumbWrap.classList.remove('rt-loc-thumb-drag');
                                            const file = ev.dataTransfer?.files?.[0];
                                            if (!file || !file.type.startsWith('image/')) return;
                                            try {
                                                const dataUrl = await fileToDataUrl(file);
                                                const scaled = await scaleImageToLandscape(dataUrl);
                                                await applyLocationImageData(locFullPath, scaled);
                                                toastr.success(`Location image applied for ${locFullPath}`, 'Location Image');
                                                await refreshManifest();
                                            } catch (err) {
                                                toastr.error('Failed to apply location image.', 'Location Image');
                                            }
                                        });
                                    }

                                    let entryBody = null;
                                    if (node.item) {
                                        const dirtySnap = isDirty ? manifestDrafts.get(node.item) : null;
                                        entryBody = buildEntryBody(node.item, entryHdr, {
                                            stale: !!isDirty,
                                            dirty: dirtySnap || null,
                                            isNpcEntry: isNpcBook,
                                        });
                                        if (_openEntries.has(node.item.id)) {
                                            entryBody.style.display = 'flex';
                                            entryEl.classList.add('open');
                                        }
                                    }

                                    // Event Listeners
                                    if (hasChildren) {
                                        const toggleBtn = entryHdr.querySelector('.rt-agent-subfolder-toggle');
                                        const toggleSubfolder = (e) => {
                                            e.stopPropagation();
                                            const opening = childrenContainer.style.display === 'none';
                                            childrenContainer.style.display = opening ? 'flex' : 'none';
                                            if (toggleBtn) {
                                                toggleBtn.textContent = opening ? '▼' : '▶';
                                            }
                                            if (opening) {
                                                _manifestOpenSubFolders.add(nodePath);
                                            } else {
                                                _manifestOpenSubFolders.delete(nodePath);
                                            }
                                        };
                                        if (toggleBtn) {
                                            toggleBtn.addEventListener('click', toggleSubfolder);
                                        }
                                        if (!node.item) {
                                            entryHdr.addEventListener('click', toggleSubfolder);
                                        }
                                    }

                                    if (node.item) {
                                        entryHdr.addEventListener('click', (e) => {
                                            if (/** @type {HTMLElement} */ (e.target).closest('.rt-agent-subfolder-toggle, .rt-agent-entry-delete, .rt-agent-entry-clean, .rt-agent-entry-edit, .rt-agent-entry-pin, .rt-agent-entry-view-npc, .rt-agent-entry-save-npc, .rt-agent-entry-view-loc, .rt-dungeon-map-badge, .rt-dungeon-map-delete, .rt-dungeon-map-create, .rt-dungeon-map-actions, .rt-loc-thumb-wrap')) return;
                                            const opening = entryBody.style.display === 'none';
                                            entryBody.style.display = opening ? 'flex' : 'none';
                                            if (opening) {
                                                _openEntries.add(node.item.id);
                                                entryEl.classList.add('open');
                                            } else {
                                                _openEntries.delete(node.item.id);
                                                entryEl.classList.remove('open');
                                            }
                                        });
                                    }

                                    entryEl.appendChild(entryHdr);
                                    if (entryBody) {
                                        entryEl.appendChild(entryBody);
                                    }
                                    if (hasChildren) {
                                        entryEl.appendChild(childrenContainer);
                                        const sortedKeys = Array.from(node.children.keys()).sort((a, b) => compareNodeKeys(a, b, bookName));
                                        for (const key of sortedKeys) {
                                            renderNode(node.children.get(key), childrenContainer);
                                        }
                                    }

                                    parentElement.appendChild(entryEl);
                                };

                                // Render tree children under folderBody
                                const sortedRootKeys = Array.from(rootNode.children.keys()).sort((a, b) => compareNodeKeys(a, b, bookName));
                                for (const key of sortedRootKeys) {
                                    renderNode(rootNode.children.get(key), folderBody);
                                }

                            } // end !useNpcCardView

                            folder.appendChild(folderHdr);
                            folder.appendChild(folderBody);
                            list.appendChild(folder);
                        }
                    } catch (e) {
                        if (!isCurrent() || gen !== _manifestRenderGen) return;
                        console.error('[RPG Tracker] getLorebookManifest decoupled failed:', e);
                        const existingLoading = list.querySelector('#rt-agent-manifest-loading');
                        if (existingLoading) existingLoading.innerHTML = '<span style="color:#ff5555;">Error loading manifest.</span>';
                    }
                };
                await lorebookRenderTask();
            } catch (e) {
                if (!isCurrent() || gen !== _manifestRenderGen) return;
                console.error('[RPG Tracker] refreshManifest failed:', e);
                list.innerHTML = '<div style="text-align: center; color: #ff5555; font-size: 0.769em; padding: 10px;">Error rendering Player Character.</div>';
            }
        };

        const fullRefreshSources = new Set(['manual-button', 'layout-toggle', 'rollback', 'redo']);
        const refreshManifest = createCoalescedRefresh(performManifestRefresh, {
            mergeArgs: (queued, incoming) => {
                const queuedSource = queued?.[0] || 'auto';
                const incomingSource = incoming?.[0] || 'auto';
                return [fullRefreshSources.has(queuedSource) ? queuedSource : incomingSource];
            },
        });


    const view = Object.freeze({ refresh: refreshManifest });
    views.set(agentPanel, view);
    return view;
}

/** Refresh the actual mounted owner; never redirects an old panel's work to a new one. */
export async function refreshCampaignRecordsView(source = 'auto') {
    const panel = document.getElementById('rpg-tracker-agent');
    if (!panel || panel.isConnected === false) return;
    await views.get(panel)?.refresh(source);
}
