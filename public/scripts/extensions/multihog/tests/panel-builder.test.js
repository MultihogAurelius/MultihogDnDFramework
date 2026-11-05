vi.mock('../src/ui/panel/campaign-records-controller.js', () => ({ mountCampaignRecordsView: vi.fn(), refreshCampaignRecordsView: vi.fn(async () => {}) }));
vi.mock('../../../multihog/tracker-view.js', () => ({ syncMemoView: vi.fn(), refreshRenderedView: vi.fn() }));
vi.mock('../../../multihog/schedule-status.js', () => ({ renderEvolutionScheduleStatus: vi.fn() }));
vi.mock('../../../multihog/npc-detail-dialog.js', () => ({ showNpcDetail: vi.fn() }));
vi.mock('../../../multihog/active-lore-view.js', () => ({ renderActiveLoreView: vi.fn() }));
vi.mock('../../../multihog/location-detail-dialog.js', () => ({ showLocationDetail: vi.fn(), getLocationDescription: vi.fn() }));
vi.mock('../../../multihog/card-sections-view.js', () => ({ renderSectionsHtml: vi.fn() }));
vi.mock('../../../multihog/campaign-card-library.js', () => ({ saveCampaignNpcToLibrary: vi.fn() }));
vi.mock('../../../multihog/player-card-dialog.js', () => ({ showPlayerCardDetail: vi.fn() }));
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../native-generation-profile.js', () => ({ resolveNativeUtilityProfile: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
vi.mock('../../../popup.js', () => ({ Popup: vi.fn(), callGenericPopup: vi.fn(), POPUP_TYPE: {}, POPUP_RESULT: {} }));
vi.mock('../map-evolution.js', () => ({ loadMappedEvolutionSite: vi.fn(), runMapEvolutionPass: vi.fn() }));
vi.mock('../../../multihog/player-card-editor.js', () => ({ createPlayerCardEditor: vi.fn() }));
vi.mock('../../../multihog/npc-entry-editor.js', () => ({ createNpcEntryEditor: vi.fn() }));
vi.mock('../../../multihog/npc-creation-client.js', () => ({ createNpcCreator: vi.fn() }));
vi.mock('../../../multihog/location-display-settings.js', () => ({ showLocationDisplaySettings: vi.fn() }));
vi.mock('../../../multihog/npc-card-settings.js', () => ({ showNpcCardSettings: vi.fn() }));
vi.mock('../immersion.js', () => ({ buildImmersionSceneState: vi.fn(), loadLocationEntryByPath: vi.fn(), loadNpcEntryByKey: vi.fn(), renderImmersionViewHtml: vi.fn() }));
vi.mock('../../../multihog/visual-settings-dialogs.js', () => ({ showLocationImageSettingsMenu: vi.fn() }));
import { readFileSync } from 'node:fs';
import {
    createPanel,
    resolveModeAfterAgentAttach,
} from '../src/ui/panel/panel-builder.js';
import { renderMapEvolutionHistoryHtml } from '../src/ui/panel/dungeon-map-panel.js';
import { buildPanelMarkup } from '../src/ui/panel/panel-markup.js';

describe('panel builder', () => {
    it('uses the captured first-party location preferences controller without delayed input binding or a settings snapshot', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        const block = source.slice(source.indexOf("const locSettingsBtn = folderHdr.querySelector('.rt-loc-settings-btn')"), source.indexOf('//  NPC HELPERS'));
        expect(block).toContain('await showLocationDisplaySettings(');
        expect(block).not.toMatch(/getSettings|persistOwnedFieldsNow|applyLocationImageSetting|setTimeout/);
    });
    it('NPC approval uses a captured atomic creator rather than full-book writes and split activation saves', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        const start = source.indexOf('const createNpcFromCharCard');
        const flow = source.slice(start, source.indexOf('const NPC_CREATOR_OVERLAY_ID', start));
        expect(flow).toContain('await creator.add({ name, content, keywords: keys })');
        expect(flow).not.toContain('/api/worldinfo/edit');
        expect(flow).not.toContain('persistLorebookScopeState');
        expect(flow).not.toContain('npcRelationshipValues');
        expect(source).toContain('const npcCreator = await createNpcCreator(bookName)');
        expect(source).not.toContain('sendStateRequest');
        expect(source).not.toContain('parseNpcTag');
        expect(source).not.toContain('gatherNpcCampaignContext');
        expect(source).toContain("npcCreator.generate('minimal-review', { externalKey: char.avatar })");
        expect(source).toContain("npcCreator.generate('adapt', { libraryId: rec.id })");
        expect(source).toContain('const nameInput = field(\'Name\', npc.name)');
    });
    it('NPC dialog writes and AI previews use an inspected compact entry, not whole-book browser snapshots', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        expect(source).toContain('showNpcDetail(item, parseRelationship(item.id))');
        const flow = readFileSync(new URL('../../../multihog/npc-detail-dialog.js', import.meta.url), 'utf8');
        expect(flow).toContain('await createNpcEntryEditor(item.id)');
        expect(flow).toContain('npcEditor.saveContent(content)');
        expect(flow).toContain('npcEditor.generate(instructions)');
        expect(flow).not.toContain('sendStateRequest');
        expect(flow).not.toContain('updateLorebookEntry');
        expect(flow).toContain('npcPaneEpoch !== epoch');
    });
    it('routes Player Card editing through the revisioned store and server-owned intent controller', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        const pcFlow = source.slice(source.indexOf('// ── Player Character Rendering'), source.indexOf('const forceFullRefresh'));
        expect(pcFlow).toContain('createPlayerCardEditor()');
        expect(pcFlow).toContain('showPlayerCardDetail(false, { editor: pcEditor })');
        const dialog = readFileSync(new URL('../../../multihog/player-card-dialog.js', import.meta.url), 'utf8');
        expect(dialog).toContain('pcEditor.generate(instructions)');
        expect(pcFlow).toContain('pcEditor.unlink()');
        expect(pcFlow).not.toContain('sendStateRequest');
        expect(pcFlow).not.toContain('pc.bio =');
        expect(pcFlow).not.toContain('delete s.playerCharacter');
        expect(dialog).toContain('paneEpoch !== epoch');
        expect(dialog).toContain('aiPreviewText.value !== previousPreview');
        expect(dialog).toContain('popup.onClosing = async');
        expect(dialog).not.toContain('SillyTavern.getContext');
    });
    it('never offers the retired tag-based mode and exposes only a one-way disable action for old configuration', () => {
        const settings = { enabled: true, currentMemo: '', routerBasicMode: true, routerBasicSystemPromptTemplate: 'Custom old prompt.' };
        expect(buildPanelMarkup({ settings, agentPanelCollapsedClass: '' })).toContain('id="rt-agent-retire-basic"');
        expect(settings.routerBasicSystemPromptTemplate).toBe('Custom old prompt.');
        settings.routerBasicMode = false;
        const markup = buildPanelMarkup({ settings, agentPanelCollapsedClass: '' });
        expect(markup).not.toContain('id="rt-agent-retire-basic"');
        expect(markup).not.toContain('rt-agent-router-basic');
        const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const html = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(entry).not.toContain('settings.routerBasicMode = $(this)');
        expect(entry).not.toContain('routerBasicSystemPromptTemplate');
        expect(entry).not.toContain('rpg_tracker_router_modular_prompt');
        expect(html).not.toContain('rpg_tracker_router_fragments_basic');
        expect(html).not.toContain('rpg_tracker_router_basic_mode');
    });

    it('sends typed Lorebook intents instead of invoking the browser router loop', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        expect(source).not.toContain('runRouterPass');
        expect(source).not.toContain('__CLEANUP__');
        expect(source).toContain("captureLorebookTask().run({ mode: 'update' })");
        expect(source).toContain("cleanupTask.run({ mode: 'cleanup', entryIds: [item.id], instruction: customInstructions })");
        expect(source).toContain("cleanupTask.run({ mode: 'cleanup', instruction: customInstructions })");
        expect(source).toContain('choice && cleanupTask.isCurrent()');
        expect(source).not.toContain("document.getElementById('rt-entry-clean-instructions')");
        expect(source).not.toContain("document.getElementById('rt-global-clean-instructions')");
        expect(source).toContain("popup.content.querySelector('#rt-entry-clean-instructions')");
        expect(source).toContain("popup.content.querySelector('#rt-global-clean-instructions')");
    });
    it('commits Lorebook Agent module definitions without a whole-settings save', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        const editor = readFileSync(new URL('../../../multihog/lore-definition-controls.js', import.meta.url), 'utf8');
        expect(source).toContain('mountLoreDefinitionControls(agentPanel, { buildSlotBar })');
        expect(source).not.toContain('persistRouterDefinition');
        expect(editor).toContain("type: 'stock-set', id, field, value");
        expect(editor).toContain("type: 'custom-set', id: tag.tag, field, value");
        expect(editor).not.toMatch(/\b(saveSettings|getSettings|saveGlobalFields)\s*\(/);
    });

    it('saves panel changes by owning field, including debounced inputs and cross-field edits', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        for (const call of [
            'await showNpcCardSettings(',
            'await showLocationDisplaySettings(',
            'await restoreTrackerHistory(getTrackerHistoryIndex())',
            'await clearTrackerDocument();',
        ]) {
            expect(source).toContain(call);
        }
        expect(source).not.toContain("persistOwnedFieldsNow(['routerBasicMode']");

        expect(source).toContain('bindMapUpdaterCadence(mapRunEveryInput)');
        expect(source).not.toContain("persistOwnedFieldsDebounced(['mapUpdaterRunEvery']");
        expect(source).toContain('refreshNativeAgentConfiguration(document)');
        expect(source).not.toContain("persistOwnedFields(['paused']");
        expect(source).not.toContain('s.paused = !s.paused');
        const policies = readFileSync(new URL('../../../multihog/agent-policy-contract.js', import.meta.url), 'utf8');
        expect(policies).toContain("['rpg-tracker-pause-btn', 'paused', 'toggle']");
        expect(source).not.toContain("persistOwnedFieldsDebounced(['routerMaxActivations']");
        const cadence = source.slice(source.indexOf('const mapRunEveryInput ='), source.indexOf('const manualRunBtn ='));
        expect(cadence).not.toContain('getSettings');
        expect(cadence).not.toContain("$('#rpg_map_updater_run_every')");

        expect(source.match(/\bsaveSettings\s*\(/g) || []).toHaveLength(0);
        expect(source).toContain('readNpcLibrary()');
        expect(source).not.toContain("persistOwnedFields(['npcLibrary'], 'NPC library')");
        expect(source).not.toContain('sanitizeNpcLibraryRecords');
        expect(source).toContain('libraryEditor = createNpcLibraryEditor(record.id)');
        expect(source).toContain('await libraryEditor.save(');
        expect(source).toContain('const editor = createNpcLibraryEditor(rec.id, { expectedRevision: libraryRevision })');
        expect(source).toContain('await editor.remove()');
        expect(source).not.toMatch(/applyNpcPortraitSetting|setNpcRelationshipMaxForCurrentChat/);
        expect(source).not.toContain('applyLocationImageSetting');
        expect(source).toContain('bindRouterLogClear({ button: logClear, renderRouter });');
        expect(source).not.toContain('persistLorebookScopeState');
        expect(source).toContain("togglePanelUi('renderedViewActive')");
        expect(source).not.toContain('runtimeState.renderedViewActive');
        expect(source).not.toContain('s.currentMemo = snapshot;');
        expect(source).not.toContain('clearMemoAndMapHistory(settings);');
        const history = source.slice(source.indexOf('// Restore via label click'), source.indexOf('// Clear memo button'));
        expect(history).not.toContain('saveChatState');
        expect(history).not.toContain('saveSettings');
        expect(history).not.toContain('restoreActiveDungeonMapHistory');
    });

    it('loads independently from the application entry point', () => {
        expect(typeof createPanel).toBe('function');
    });

    it('restores the tracker pane when the agent is attached during CHAT', () => {
        expect(resolveModeAfterAgentAttach(true, 'agent')).toBe('tracker');
        expect(resolveModeAfterAgentAttach(false, 'agent')).toBe('agent');
        expect(resolveModeAfterAgentAttach(false, 'tracker')).toBe('tracker');
    });

    it('always opens a rebuilt UI on State Tracker regardless of the saved tab', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        expect(source).toContain('const initialContentMode = resetPanelContentMode()');
        expect(source).not.toContain('trackerContentMode');
        expect(source).not.toContain("localStorage.setItem('rpg_tracker_content_mode'");
    });

    it('shows a private-map viewer button on mapped Lorebook Agent locations', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        expect(source).toContain('node.item?.has_dungeon_map');
        expect(source).toContain('rt-dungeon-map-badge');
        expect(source).toContain('View private dungeon map (alpha) attached to this root Location');
        expect(source).toContain('openDungeonMapPopup');
        expect(source).toContain('openDungeonMapReadablePopup');
        expect(source).toContain('rt-dungeon-map-delete');
        expect(source).toContain('rt-dungeon-map-create');
        expect(source).toContain('deleteDungeonMapFromLocationEntry');
        expect(source).toContain('captureArchitectTask()');
        expect(source).toContain('siteId: node.item.id');
        expect(source).not.toContain('runMapArchitect');
        expect(source).not.toContain('allowOffsite: true');
        expect(source).toContain('Create a private map for this location root');
        expect(source).toContain('Remove the private map from this Location (keeps CORE)');
        expect(source).not.toContain('startUserRequestedAreaMapGeneration');
        expect(source).not.toContain('renderDungeonMapReadableHtml');
        expect(source).not.toContain('revealAll: true');
        expect(source).toContain('stripDungeonMapSection(item.content');
        expect(source).toContain("Math.round(stripDungeonMapSection(node.item.content || '').length / 4)");
        expect(source).toContain('rt-map-create-mode');
        expect(source).toContain("mode: 'infer'");
        expect(source).not.toContain('inferMapArchitectArgs');
        expect(source).toContain("value=\"auto\" checked");
        expect(source).toContain('rt-map-create-lookback');
        expect(source).toContain('if (!task.isCurrent() || result.detached)');
        expect(source).toContain('id="rt-map-create-manual" hidden');
        expect(source).toContain('rt-loc-add-mapped-btn');
        expect(source).toContain('rt-loc-maps-guide-btn');
        expect(source).toContain('Maps Guide');
        expect(source).toContain('What Are Maps?');
        expect(source).toContain('World Progression and Map Evolution interaction');
        expect(source).toContain('promptAndCreateMappedLocation');
        expect(source).toContain('requireNew: true');
        expect(source).toContain('locationKeys');
        expect(source).toContain('The location name is added automatically');
        expect(source).toContain('rt-map-loc-mode');
        expect(source).toContain('rt-map-loc-brief');
        expect(source).toContain('rt-map-loc-lookback');
        expect(source).toContain('0 uses no recent chat');
        expect(source).toContain('Optional reference context');
        expect(source).toContain('data-map-context-lorebooks');
        expect(source).toContain('data-map-context-character-cards');
        expect(source).toContain('populateMapCreationContextOptions');
        expect(source).toContain('rt-map-create-mode');
        expect(source).toContain('referenceBookIds: form.referenceBookIds');
        expect(source).toContain('referenceCharacterIds: form.referenceCharacterIds');
        expect(source).not.toContain('selectedCharacterCardReference');
        const creationForms = source.slice(source.indexOf('async function promptAndRunLorebookAgentMap'),
            source.indexOf('export function resolveModeAfterAgentAttach'));
        expect(creationForms).not.toContain('ctx.characters');
        expect(creationForms).not.toContain('lorebookNames');
        expect(source).not.toContain('Keywords are required');
        expect(source).not.toContain('Include the location name.');
        expect(source).toContain('Add Mapped Location');
        expect(source).toContain('onClosing');
        expect(source).toContain('popup.dlg');
        expect(source).toContain('#rt-map-loc-name');
        expect(source).toContain('value="INTERIOR"');
        expect(source).toContain('value="NONE"');
        expect(source).toContain('data-map-include-site');
        expect(source).toContain("include: [...root.querySelectorAll('input[data-map-include-site]:checked')]");
        expect(source).toContain("['DUNGEON', 'INTERIOR'].includes(item.kind)");
    });

    it('ships distinct structured settlement-site icons and ordering', () => {
        const icons = readFileSync(new URL('../dungeon-map-icons.js', import.meta.url), 'utf8');
        expect(icons).toContain("'BUILDING'");
        expect(icons).toContain("'SUBDUNGEON'");
        expect(icons).toContain("'SUBINTERIOR'");
        expect(icons).toContain("BUILDING: new URL('./src/ui/SVG/building.svg'");
        expect(icons).toContain("SUBDUNGEON: new URL('./src/ui/SVG/subdungeon.svg'");
        expect(icons).toContain("SUBINTERIOR: new URL('./src/ui/SVG/subinterior.svg'");
    });

    it('probes the mapped site on first panel build so Visuals/Map does not wait for a settings toggle', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        expect(source).toContain('dungeonRealityEnabled || !s.locationImages || s.agentImmersionMode');
        expect(source).toContain('void refreshImmersionView()');
        expect(source).toContain('void Promise.resolve(refreshManifest()).then(() => {');
        const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const agentView = readFileSync(new URL('../../../multihog/agent-view-refresh.js', import.meta.url), 'utf8');
        expect(agentView).toContain('Still probe the mapped site so Visuals/Map is ready on first open.');
        const immersion = readFileSync(new URL('../immersion.js', import.meta.url), 'utf8');
        expect(immersion).toContain('playerFacing: !isDungeonMapRevealAll()');
        const trackerView = readFileSync(new URL('../../../multihog/tracker-view.js', import.meta.url), 'utf8');
        expect(trackerView).toContain('getTrackerHistoryIndex(history)');
        expect(indexSource).not.toContain('runtimeState.dungeonMapHistoryOverlay');
        expect(indexSource).toContain('await refreshTrackerHistory();');
        const start = trackerView.indexOf('export function syncMemoView()');
        const end = trackerView.length;
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const view = trackerView.slice(start, end);
        expect(view).not.toMatch(/restoreActiveDungeonMapHistory|saveWorldInfoSnapshot|fetch\(/);
        expect(indexSource).not.toContain('liveDungeonMapBackup');
    });

    it('opens a knowledge-filtered site inspector from Visuals/Map', () => {
        const source = readFileSync(new URL('../src/ui/panel/dungeon-map-panel.js', import.meta.url), 'utf8');
        expect(source).toContain('bindDungeonMapPan');
        expect(source).toContain('bindDungeonMapAssetPopups');
        expect(source).toContain('document.body.appendChild(tip)');
        expect(source).toContain("tip.setAttribute('popover', 'manual')");
        expect(source).toContain('onClose: () => hideDungeonMapAssetTip()');
        expect(source).toContain('ensureDungeonMapKindArtStyles');
        expect(source).not.toContain("anchor.closest('dialog, .popup')");
        expect(source).not.toContain('popupContent.dataset.assetTipScroll');
        expect(source).toContain("root.classList.contains('rt-dungeon-graph-scroll')");
        expect(source).toContain('openDungeonMapReadablePopup');
        expect(source).toContain('Reveal All');
        expect(source).toContain('Map Entries');
        expect(source).toContain('Raw JSON');
        expect(source).toContain('Save JSON');
        expect(source).toContain('parseEditableDungeonMapJson');
        expect(source).toContain('createManualMapEditor(siteId)');
        expect(source).not.toContain('persistManualDungeonMapDocument');
        expect(source).toContain('await mapEditor.save(parsed.document)');
        expect(source).toContain('<textarea class="rt-dungeon-map-raw"');
        const css = readFileSync(new URL('../style.css', import.meta.url), 'utf8');
        expect(css).toContain('.rt-dungeon-graph-asset-tip');
        expect(css).toMatch(/\.rt-dungeon-map-popup\s*\{[^}]*text-align:\s*left;/);
        expect(css).toMatch(/\.rt-dungeon-map-raw\s*\{[\s\S]*?text-align:\s*left;[\s\S]*?white-space:\s*pre;/);
        expect(source).toContain('Map Evolution History');
        expect(source).toContain('Map Evolution: Run Now');
        expect(source).toContain('Testing Ground');
        expect(source).toContain('data-map-graph');
        expect(source).toContain('await revealEditor.set(enabled)');
        expect(source).not.toContain('persistDungeonMapRevealAll');
        expect(source).toContain('isDungeonMapRevealAll');
        expect(source).toContain('playerFacing: !revealAll');
        expect(source).toContain('openMapEvolutionTestingGround');
        expect(source).toContain('allowVerticalScrolling: true');
        expect(css).toContain('.popup-content:has(.rt-dungeon-map-popup)');
        expect(css).toMatch(/\.rt-dungeon-map-evolution-history\s*\{[\s\S]*?overflow-y:\s*auto;/);
        expect(source).toContain('reloadInspectorFromLiveMap');
        expect(source).toContain('await reloadInspectorFromLiveMap()');
        expect(source).toContain('siteIds: [siteId]');
        expect(source).toContain('await createManualMapEditor(siteId)');
        expect(source).not.toContain('loadMappedEvolutionSite');
        expect(source).toContain('mapAssetGlyphFromEventTarget');
        expect(source).toContain('assetTipPinned');
        expect(source).toContain("scroll.addEventListener('click'");
        expect(source).toContain('pinDungeonMapAssetTip');
        expect(source).toContain('rt-dungeon-map-view-row');
        expect(source).toContain('Direct Prompt</button>');
        expect(source).toContain('bindMapUpdaterDirectControls(popupDom');
        expect(source).toContain('siteRoot: site');
        expect(source).toContain('bindMapDirectControls(root');
        const controls = readFileSync(new URL('../../../multihog/map-direct-controls.js', import.meta.url), 'utf8');
        expect(controls).toContain('captureUpdaterTask');
        expect(controls).toContain('await editor.flush()');
        expect(source).not.toContain('runMapUpdaterPassRef');
    });

    it('keeps material Evolution history private until Reveal All is enabled', () => {
        const backlog = {
            'LOC:3': [
                {
                    kind: 'commit', at: 'Day 2, 08:00', elapsedMinutes: 60,
                    operationId: 'evo-secret-riot', summary: 'Morrowfen: added hidden rioters in docks',
                },
                {
                    kind: 'quiet', at: 'Day 2, 09:00', elapsedMinutes: 60, passes: 2,
                    summary: '2 consecutive Map Evolution passes committed no material change.',
                },
            ],
        };
        const protectedHtml = renderMapEvolutionHistoryHtml(backlog, 'LOC:3');
        expect(protectedHtml).toContain('Material details hidden');
        expect(protectedHtml).not.toContain('hidden rioters');
        expect(protectedHtml).not.toContain('evo-secret-riot');
        expect(protectedHtml).toContain('2 passes');

        const revealedHtml = renderMapEvolutionHistoryHtml(backlog, 'LOC:3', { revealAll: true, siteRoot: 'Morrowfen' });
        expect(revealedHtml).toContain('hidden rioters');
        expect(revealedHtml).not.toContain('Morrowfen:');
        expect(revealedHtml).toContain('evo-secret-riot');
    });

    it('expands Run Research Now into Lorebook Agent and Map Updater', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        expect(source).toContain('task.run({ lookback: Math.min(100, s.routerLookback || 4) })');
        expect(source).toContain('rt-research-lorebook');
        expect(source).toContain('rt-research-map-updater');
        expect(source).toContain('rt-research-map-evolution');
        expect(source).toContain('promptMappedEvolutionSites');
        expect(source).toContain('siteRoots');
        expect(source).toContain('listMappedEvolutionSites');
        expect(source).toContain("toastr['info']('Starting Lorebook Agent pass...')");
        expect(source).toContain("toastr['info']('Starting Map Updater pass...')");
        expect(source).toContain("toastr['info']('Starting Map Evolution pass...')");
    });

    it('shares Stop and tabbed Agent Console with Map Updater without NPC auto-portraits', () => {
        const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        const indexSource = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(source).toContain('stopRouterPass()');
        expect(source).toContain('stopMapUpdaterPass()');
        expect(source).toContain('stopMapEvolutionPass()');
        expect(source).toContain("skipped === 'stopped'");
        expect(source).toContain("toastr['info']('Stopped.', 'Map Updater')");
        expect(source).toContain("source === 'lorebook_agent'");
        expect(source).toContain('checkAndTriggerAutoGenerations(refreshAll)');
        expect(source).toContain('rt-agent-terminal-tabs');
        expect(source).toContain('resolveTerminalSource');
        const progress = readFileSync(new URL('../../../multihog/generation-progress-view.js', import.meta.url), 'utf8');
        expect(progress).toContain("stop.style.display = busy ? 'flex' : 'none'");
        expect(progress).toContain('running || isUpdaterTaskRunning() || isMapEvolutionRunning() || serverAgentBusy');
        expect(indexSource).toContain('stopMapUpdaterPass');
        expect(indexSource).toContain('stopMapEvolutionPass');
    });
});
