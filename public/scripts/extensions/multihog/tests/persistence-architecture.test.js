import { readFileSync, readdirSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAMPAIGN_STATE_KEYS, LORE_SCOPE_STATE_KEYS } from '../src/state/sqlite-state-store.js';

function javascriptFiles(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        if (entry.name === 'tests' || entry.name === 'node_modules') return [];
        const url = new URL(`${entry.name}${entry.isDirectory() ? '/' : ''}`, directory);
        if (entry.isDirectory()) return javascriptFiles(url);
        return entry.name.endsWith('.js') && statSync(url).isFile() ? [url] : [];
    });
}

const root = new URL('../', import.meta.url);
const firstPartyRoot = new URL('../../../multihog/', import.meta.url);

describe('SQLite-only persistence architecture', () => {
    it('owns prompt-release reset and acknowledgement through one typed server intent', () => {
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(index).toContain('installPromptReleaseUpdates(document');
        expect(index).not.toContain('_runPromptDefaults');
        expect(index).not.toContain('acknowledgePromptDefaults');
        expect(index).not.toContain('persistPromptDefaultsAck');
        for (const file of ['prompt-release-ui.js', 'prompt-release-controller.js']) {
            const source = readFileSync(new URL(`../../../multihog/${file}`, import.meta.url), 'utf8');
            expect(source).not.toMatch(/getSettings|saveSettings|runtimeState|setTimeout/);
        }
    });
    it('has no setup activation bypass in browser or first-party runtime', () => {
        const sources = [...javascriptFiles(root), ...javascriptFiles(new URL('../../../multihog/', import.meta.url)),
            ...javascriptFiles(new URL('../../../../../src/multihog/', import.meta.url))];
        for (const file of sources) expect(readFileSync(file, 'utf8'), file.pathname).not.toContain('chatSetupLinkEnabled');
        expect(readFileSync(new URL('../settings.html', import.meta.url), 'utf8')).not.toContain('rpg_tracker_chat_setup_link_enabled');
    });
    it('has no legacy setup or embedded portrait migration routines', () => {
        const setup = readFileSync(new URL('../src/state/chat-setup.js', import.meta.url), 'utf8');
        const portraits = readFileSync(new URL('../portrait-storage.js', import.meta.url), 'utf8');
        expect(setup).not.toMatch(/migrateChatSetupCatalogs|upgradeLegacySetup|collectLegacySetupArrays/);
        expect(portraits).not.toMatch(/migrateAllEmbeddedPortraits|async function migratePortraitMap/);
    });
    it('has no runtime import or request for retired recovery authorities', () => {
        const source = javascriptFiles(root).map(url => readFileSync(url, 'utf8')).join('\n');
        for (const retired of [
            'snapshotPortraitMapsForChat', 'loadPortraitMapsForChat', 'migrateLegacyPortraitMapsToChat',
            'notePortraitMapsMutated', 'noteAllPortraitMapsMutated', 'getPortraitMapMutationEpoch',
        ]) expect(source).not.toContain(retired);
        for (const retired of [
            'durable-persistence.js', 'durable-persistence-storage.js', 'durable-checkpoint-codec.js',
            'memo-recovery.js', 'critical-settings-backup.js', 'main-sysprompt-backup.js',
            'portrait-chat-scope.js', 'local-chat-map.js',
        ]) expect(source).not.toContain(retired);
        expect(source).not.toContain("'/api/files/upload'");
        expect(source).not.toMatch(/multihog_state_[ab]\.bin/);
    });

    it('limits Multihog browser writes to approved UI preferences and geometry owners', () => {
        const keys = new Set([
            'rpg_tracker_active_tab', 'rpg_tracker_agent_detached', 'rpg_tracker_benched_expanded',
            'rpg_tracker_adventure_companion_collapsed', 'rpg_tracker_adventure_companion_detached',
            'rpg_tracker_adventure_companion_open', 'rpg_tracker_collapsed', 'rpg_tracker_delta_height',
            'rpg_tracker_detached', 'rpg_tracker_dungeon_map_detached', 'rpg_tracker_party_compact',
            'rpg_tracker_geometry_adventure_companion', 'rpg_tracker_geometry_debug_viewer',
            'rpg_tracker_geometry_lorebook_agent', 'rpg_tracker_visible',
        ]);
        // These owners build a geometry key for a panel or validate against the typed UI definitions.
        const dynamic = new Map([
            [new URL('ui-geometry.js', root).href, ['customKey', 'key']],
            [new URL('src/ui/panel/detached-panel.js', root).href, ['geoKey']],
            [new URL('panel-ui-state.js', firstPartyRoot).href, ['storageKey']],
        ]);
        for (const url of [...javascriptFiles(root), ...javascriptFiles(firstPartyRoot)]) {
            const source = readFileSync(url, 'utf8');
            expect(source, url.pathname).not.toMatch(/\bindexedDB\s*(?:\?\.)?\.?\s*open\s*\(|\bsessionStorage\s*\.\s*setItem\s*\(/);
            const literals = new Map([...source.matchAll(/\bconst\s+(\w+)\s*=\s*['"]([^'"]+)['"]/g)]
                .map(([, name, value]) => [name, value]));
            for (const [, expression] of source.matchAll(/\.setItem\s*\(\s*([^,\n]+)/g)) {
                const key = expression.trim();
                if (dynamic.get(url.href)?.includes(key)) continue;
                const value = literals.get(key) ?? key.replace(/^['"]|['"]$/g, '');
                expect(keys.has(value), `${url.pathname}: ${key}`).toBe(true);
            }
        }
    });

    it('keeps browser-local writes limited to UI geometry and short-lived view state', () => {
        const source = javascriptFiles(root).map(url => readFileSync(url, 'utf8')).join('\n');
        expect(source).not.toContain("localStorage.setItem('rpg_tracker_chat_prefs_v1'");
        expect(source).not.toContain("localStorage.setItem('rpg_tracker_companion_by_chat_v1'");
        expect(source).not.toContain("indexedDB.open('multihog-durable-persistence'");
    });

    it('requires loaded database documents without retaining a whole-state startup snapshot queue', () => {
        const client = readFileSync(new URL('../../../app-state-client.js', import.meta.url), 'utf8');
        const store = readFileSync(new URL('../src/state/sqlite-state-store.js', import.meta.url), 'utf8');
        expect(client).toContain('onStartupReady(listener)');
        expect(store).toContain('appStateClient.beginWrite({ mutationId: body.mutationId })');
        for (const retired of ['pendingSnapshot', 'persistSnapshot', 'saveStateDocuments', 'markStateDirty']) {
            expect(store).not.toContain(retired);
        }
        const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(index).not.toMatch(/\bsaveSettings\(/);
        expect(index).not.toMatch(/\bsaveChatState\(/);
    });

    it('stores activation and pinning only in lorebook scope state', () => {
        const scopeKeys = ['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys',
            'pinnedRouterKeys', 'campaignBooks', 'routerLog'];
        expect(LORE_SCOPE_STATE_KEYS).toEqual(expect.arrayContaining(scopeKeys));
        for (const key of scopeKeys) expect(CAMPAIGN_STATE_KEYS).not.toContain(key);
    });

    it('keeps the live Multihog object outside SillyTavern extension settings', () => {
        const store = readFileSync(new URL('../src/state/sqlite-state-store.js', import.meta.url), 'utf8');
        const settings = readFileSync(new URL('../state-manager.js', import.meta.url), 'utf8');
        expect(store).not.toContain('settingsRoot');
        expect(store).not.toContain('moduleName');
        expect(settings).not.toContain('SillyTavern.getContext()');
        expect(settings).not.toContain('extensionSettings');
    });

    it('leaves campaign state in the SQLite recycle bin when a chat is soft-deleted', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(source).not.toContain('deleteDatabaseCampaignById');
        expect(source).not.toMatch(/eventSource\.on\(event_types\.(?:CHAT_DELETED|GROUP_CHAT_DELETED)/);
    });

    it('commits raw memo typing through its tracker-only 600 ms path', () => {
        const store = readFileSync(new URL('../src/state/sqlite-state-store.js', import.meta.url), 'utf8');
        const panel = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
        expect(store).not.toContain('saveMemoDocument');
        expect(store).not.toContain('pendingMemo');
        expect(store).not.toContain('memoDrainPromise');
        expect(panel).toContain('bindRawMemoEditor(textarea');
        const editor = readFileSync(new URL('../../../multihog/raw-memo-editor.js', import.meta.url), 'utf8');
        expect(editor).toContain('editor.stage(textarea.value, 600)');
        expect(editor).toContain("component: 'tracker'");
        expect(editor).toContain('currentMemo: result.memo, quests: result.quests');
        expect(panel).not.toContain('settings.currentMemo =');
        expect(panel).not.toContain('saveSettings(false, 600);');
    });

    it('commits relationship state without the full settings save facade', () => {
        const hooks = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
        expect(hooks).not.toContain('persistRelationshipCommandChanges');
        expect(hooks).not.toContain('rpgRollbackData');
        const executor = readFileSync(new URL('../../../../../src/multihog/state-tracker-executor.js', import.meta.url), 'utf8');
        expect(executor).toContain('buildRelationshipEffects(tracker.value, commands');
        expect(executor).toContain('componentWrites: operations.length');
        expect(executor).not.toContain('saveSettings');
    });

    it('retires unreachable browser quest and scheduler writers instead of keeping a second authority', () => {
        const quests = readFileSync(new URL('../quests.js', import.meta.url), 'utf8');
        expect(quests).not.toContain('checkQuestDeadlines');
        expect(quests).not.toContain('getSettings');
        expect(quests).not.toContain('rpgTracker');
        expect(quests).not.toContain('saveSettings');
        const entrypoint = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(entrypoint).not.toContain("'./quests.js'");
        expect(entrypoint).not.toContain('installQuestDebugTools');
        expect(entrypoint).not.toContain('unregisterLogQuestTool');
        const persistence = readFileSync(new URL('../src/state/chat-persistence.js', import.meta.url), 'utf8');
        expect(persistence).not.toContain('persistQuestState');
        expect(persistence).not.toContain('saveMemoDocument');
        for (const retired of ['persistWorldProgressionTimer', 'persistRouterLastRunWatermark', 'persistRouterLastRunTimestamp',
            'persistMapUpdaterLastRunWatermark', 'persistMapUpdaterLastRunTimestamp', 'persistMapEvolutionState', 'persistRelationshipState']) {
            expect(persistence).not.toContain(retired);
        }
    });

    it('commits visual portrait and scene-art fields without the full settings save facade', () => {
        const persistence = readFileSync(new URL('../src/state/chat-persistence.js', import.meta.url), 'utf8');
        const portraits = readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        const immersion = readFileSync(new URL('../immersion.js', import.meta.url), 'utf8');
        const applyPortrait = portraits.slice(
            portraits.indexOf('export async function applyPortraitData'),
            portraits.indexOf('export const POLLINATIONS_IMAGE_MODELS'),
        );
        expect(persistence).not.toContain('persistVisualState');
        expect(applyPortrait).toContain('capturePortraitReferenceEditor(entityName, selector).apply(src)');
        expect(applyPortrait).not.toContain('persistVisualState()');
        expect(applyPortrait).not.toContain('saveSettings');
        expect(portraits).not.toContain('renamePortraitEntity');
        expect(immersion).not.toMatch(/persistVisualState|sessionStorage|maybeAutoGenerateImmersionSceneArt|runRealtimeSceneArtCheck/);
        expect(immersion).not.toContain('saveChatState');
    });

    it('commits companion history through the companion component', () => {
        const companion = readFileSync(new URL('../adventure-companion.js', import.meta.url), 'utf8');
        expect(companion).not.toContain('persistCompanionState');
        expect(companion).not.toContain('flushAdventureCompanionForChat');
        expect(companion).not.toContain('sendAgentTurn');
        expect(companion).not.toContain('buildSystemPrompt');
        expect(companion).toContain('capture: captureCompanionRequest');
        expect(companion).toContain("component: 'companion', expectedRevision: component.revision");
    });

    it('declares utility cleanup without browser macro shielding or reasoning fallback', () => {
        const source = readFileSync(new URL('../../../../../src/multihog/utility-model-output.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/RT_USER_MACRO_SENTINEL|restoreUserMacro|preserveUserMacro|shieldUserMacro/);
        expect(source).not.toContain('output.content || output.reasoning');
        const context = readFileSync(new URL('../../../../../src/multihog/companion-context.js', import.meta.url), 'utf8');
        expect(context).toContain("macroExpansion: 'literal'");
        expect(context).toContain("outputCleanup: 'none'");
    });

    it('saves game-system catalog edits by owning field without rewriting wizard connection secrets', () => {
        const source = readFileSync(new URL('../game-systems.js', import.meta.url), 'utf8');
        expect(source.match(/\bsaveSettings\s*\(/g) || []).toHaveLength(0);
        const preferences = readFileSync(new URL('../../../multihog/wizard-preferences.js', import.meta.url), 'utf8');
        expect(preferences).toContain('export const WIZARD_CONTEXT_FIELDS');
        expect(source).toContain('CONTROL_ROOM_GLOBAL_FIELDS');
        expect(source).toContain('CONTROL_ROOM_CAMPAIGN_FIELDS');
        expect(source).toContain('wizard.stageContext(prefs)');
        expect(preferences).toContain("create('global-config'");
        expect(source).not.toContain('saveSettingsFields');
        expect(source).toContain('await commitControlRoomValues(operations, { context, mutationId })');
        expect(source).not.toContain('deferPersistence');
        expect(source).not.toContain('restoreControlRoomSettings');
        const client = readFileSync(new URL('../../../multihog/game-system-generation-client.js', import.meta.url), 'utf8');
        expect(client).toContain("connectionProfileId: settings.gameSystemWizardConnectionProfileId || ''");
        expect(client).toContain("callerId: 'game-system-preview'");
        expect(source).not.toContain("'gameSystemWizardOpenaiKey'");
        expect(source).not.toContain("'gameSystemWizardConnectionSource'");
        expect(client).not.toContain('openaiKey');
        expect(source).not.toContain('sendStateRequest');
        expect(client).toContain('runUtilityGeneration(');
        expect(client).not.toContain('saveSettingsFields');
    });

    it('saves panel and editor edits by owning field and debounces high-frequency inputs', () => {
        const store = readFileSync(new URL('../src/state/sqlite-state-store.js', import.meta.url), 'utf8');
        const panel = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
        const editors = readFileSync(new URL('../ui-editors.js', import.meta.url), 'utf8');
        expect(store).toContain('while (controllerSaveDrains.size)');
        expect(store).not.toMatch(/saveSettingsFieldsDebounced|saveSettingsFields\(|saveCampaignFields|saveGlobalFields|splitRuntimeState|pendingOwnedFields|ownedFieldTimer/);
        expect(panel.match(/\bsaveSettings\s*\(/g) || []).toHaveLength(0);
        expect(editors.match(/\bsaveSettings\s*\(/g) || []).toHaveLength(0);
        expect(editors).toContain('createCategoryAppearanceEditor(tag,');
        expect(editors).toContain('await moduleEditor.save(textEl.value, ps)');
        expect(editors).not.toContain('persistEditorFieldsDebounced');
        expect(editors).toContain('createCustomModuleEditor(id)');
        expect(editors).not.toContain('CUSTOM_MODULE_FIELDS');
        expect(editors).toContain('inspectCustomModuleImport(jsonString)');
        expect(editors).not.toContain("persistEditorFields(['customFields', 'blockOrder']");
        expect(editors).not.toContain("persistEditorFields(['blockOrder', 'customFields']");
        const entrypoint = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const clearStart = entrypoint.indexOf("$('#rpg_tracker_delete_all_custom_modules').on");
        expect(clearStart).toBeGreaterThan(-1);
        const clear = entrypoint.slice(clearStart, entrypoint.indexOf("$('#rt_btn_tag_library')", clearStart));
        expect(clear).toContain('inspectCustomModuleClear()');
        expect(clear).toContain('await review.submit()');
        for (const retired of ['getSettings(', 'queueUiFields(', 'parseMemoBlocks(', 'updateUIMemo(']) expect(clear).not.toContain(retired);
        expect(editors).toContain('await editor.save(Object.fromEntries(fields.map(key => [key, s[key]])))');
        expect(editors).not.toContain("persistEditorFields([presetsKey, _activeKey]");
        expect(editors).not.toContain("persistEditorFields([settingsKey, 'routerModules']");
    });

    it('commits dungeon reveal and map-updater direct fields without a full settings save', () => {
        const panel = readFileSync(new URL('../src/ui/panel/dungeon-map-panel.js', import.meta.url), 'utf8');
        expect(panel).toContain('await revealEditor.set(enabled)');
        expect(panel).not.toContain('persistDungeonRevealState');
        expect(panel).toContain('bindMapDirectControls(root');
        expect(panel).not.toContain('persistMapUpdaterDirectSettings');
        expect(panel).not.toContain('getSettings');
        expect(panel).not.toContain('saveSettings');
        expect(panel).not.toContain('saveChatState');
    });

    it('persists map-agent controls by owning field and awaits manual-run selections', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const mapControls = readFileSync(new URL('../../../multihog/evolution-site-controls.js', import.meta.url), 'utf8');
        expect(mapControls).not.toContain('saveSettings(');
        expect(mapControls).not.toContain('saveChatState(');
        expect(source).not.toContain("persistMapAgentFields(['mapUpdaterEnabled'])");
        expect(source).toContain('bindNativeAgentConfiguration(document');
        expect(source).toContain('afterSaved: onNativeConfigurationSaved');
        expect(source).toContain('trackerPanel?.refreshSchedules()');
        const configuration = readFileSync(new URL('../../../multihog/native-agent-configuration.js', import.meta.url), 'utf8');
        expect(configuration).toContain("'rpg_map_architect_system_prompt', 'mapArchitectSystemPrompt', 'text'");
        expect(configuration).toContain("'rpg_map_updater_enabled', 'mapUpdaterEnabled', 'checkbox'");
        expect(configuration).not.toContain('getSettings');
        expect(configuration).not.toContain('saveSettings');
        expect(mapControls).not.toContain("persistMapAgentFields(['mapEvolutionSystemPrompt']");
        expect(mapControls).toContain('const roots = await persistMapEvolutionSelectedRootsFromUi(editor)');
        expect(mapControls).toContain('await editor.selectMode(mode)');
        const siteControls = mapControls.slice(mapControls.indexOf('let evolutionSiteEditor ='), mapControls.indexOf('function updateMapEvolutionScheduleDisplay('));
        expect(siteControls).toContain('await openEvolutionSiteEditor()');
        expect(siteControls).toContain('await editor.interval(siteId, hours)');
        expect(siteControls).not.toContain('getSettings(');
        expect(siteControls).not.toContain('saveSettings');
        expect(siteControls).not.toContain('listMappedEvolutionSites');
        expect(source).not.toContain('persistMapAgentFields');
    });

    it('persists World Progression controls through their owning fields', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const controls = source.slice(
            source.indexOf('// ── World Progression settings'),
            source.indexOf('// ── Override Next Report button', source.indexOf('// ── World Progression settings')),
        );
        expect(controls).not.toContain('saveSettings(');
        expect(source).toContain('bindNativeScheduleControls(document');
        expect(controls).not.toContain('getSettings().worldProgressionEnabled =');
        expect(controls).not.toContain('getSettings().worldProgressionIntervalHours =');
        expect(controls).not.toContain('getSettings');
        expect(controls).not.toContain('persistWorldProgressionFields');
        const owner = readFileSync(new URL('../../../multihog/native-agent-configuration.js', import.meta.url), 'utf8');
        expect(owner).toContain("'rpg_world_progression_system_prompt', 'worldProgressionSystemPrompt', 'text'");
        expect(owner).toContain('Object.entries(AGENT_POSITION_ROLES)');
        expect(owner).toContain('pair.every(key => selected.includes(key))');
        expect(source).not.toContain('persistWorldProgressionFields');
    });

    it('persists World Skeleton controls and generated source without full settings saves', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const controls = source.slice(
            source.indexOf('const skeletonSources = bindSkeletonSourceControls(document)'),
            source.indexOf("$wpGenerateSkeleton.on('click'", source.indexOf('const skeletonSources = bindSkeletonSourceControls(document)')),
        );
        expect(controls).not.toContain('saveSettings(');
        expect(controls).not.toContain('getSettings');
        expect(controls).not.toContain('persistWorldProgressionFields');
        expect(source).not.toContain('runtimeState.refreshSkeletonLorebookList');
        expect(controls).not.toContain("persistWorldProgressionFields(['worldProgressionSkeletonAtmosphereSummary']");
        const generated = controls.slice(controls.indexOf("$wpGenerateAtmosphere.on('click'"));
        expect(generated).toContain("task.run({ mode: 'source', lookback })");
        expect(generated).toContain('if (!result.success) return;');
        expect(generated).not.toContain('persistWorldProgressionFields');
        expect(generated).not.toContain('getSettings()');
        expect(generated).not.toContain('SillyTavern.getContext()');
        expect(generated).toContain('refreshNativeAgentConfiguration()');
        expect(generated).not.toContain('$wpSkeletonAtmosphere.val(result.summary)');
        expect(controls).not.toContain("persistWorldProgressionFields(['worldProgressionSkeletonSystemPrompt']");
    });

    it('commits World Progression timeline edits through scheduler fields only', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const timeline = source.slice(
            source.indexOf('// ── Override Next Report button'),
            source.indexOf("$('#rpg_world_progression_purge_history')", source.indexOf('// ── Override Next Report button')),
        );
        expect(timeline).not.toContain('saveSettings(');
        expect(timeline).not.toContain('saveChatState(');
        expect(timeline).toContain("bindWorldNextDueControl(document.getElementById('rpg_world_progression_btn_override_next'))");
        expect(source).not.toContain('persistWorldProgressionFields');
        expect(source).not.toContain('persistMapAgentFields');
        expect(readFileSync(new URL('../../../multihog/evolution-site-controls.js', import.meta.url), 'utf8')).toContain("bindEvolutionNextDueControl(document.getElementById('rpg_map_evolution_btn_override_next'))");
        const controller = readFileSync(new URL('../../../multihog/world-next-due-control.js', import.meta.url), 'utf8');
        expect(controller).not.toContain('getSettings');
        expect(controller).not.toContain('intervalMinutes');
        expect(controller).toContain('worldProgressionNextDueAtMinutes');
        const native = readFileSync(new URL('../../../multihog/native-schedule-controls.js', import.meta.url), 'utf8');
        expect(native).toContain("worldProgressionLastFiredAtMinutes: -1, worldProgressionLastFiredPeriodLabel: '', worldProgressionNextDueAtMinutes: -1");
        expect(timeline).not.toContain('s.worldProgressionLastFiredAtMinutes = -1');
    });

    it('owns manual Tracker lore inclusion without obsolete book filters or startup catalog requests', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const policy = readFileSync(new URL('../../../multihog/agent-policy-contract.js', import.meta.url), 'utf8');
        expect(policy).toContain("'rpg_tracker_lookback_since_last_user', 'lookbackSinceLastUser', 'checkbox'");
        expect(policy).toContain("'rpg_tracker_history_count', 'trackerHistoryCount', 'number'");
        expect(source).not.toContain("persistTrackerSettingsFields(['lookbackSinceLastUser'])");
        for (const retired of ['lorebookFilter', 'refreshLorebookList', 'fetchAssociatedLorebookCatalog', 'rpg_tracker_lorebook_filter_group']) expect(source).not.toContain(retired);
        const controls = readFileSync(new URL('../../../multihog/general-configuration-contract.js', import.meta.url), 'utf8');
        expect(controls).toContain("['rpg_tracker_ctx_worldinfo', 'ctxWorldInfo', 'checkbox']");
        const markup = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(markup).toContain('Include active campaign lore in manual runs');
        expect(markup).not.toContain('rpg_tracker_lorebook_list');
    });

    it('saves Lorebook Agent cadence and injection controls by their owning fields', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const policy = readFileSync(new URL('../../../multihog/agent-policy-contract.js', import.meta.url), 'utf8');
        expect(policy).toContain("'rpg_tracker_lore_injection_position', 'loreInjectionPosition', 'position-role'");
        expect(policy).toContain("'rpg_tracker_router_default_position', 'routerDefaultPosition', 'position-role'");
        expect(policy).toContain("'rpg_tracker_router_max_activations', 'rt-agent-router-max-activations', 'routerMaxActivations'");
        expect(source).not.toContain("persistLorebookAgentFields(['routerMaxActivations']");
        expect(source).not.toContain('settings.loreInjectionPosition =');
    });

    it('saves Lorebook Agent prompt edits and resets by their exact fields', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(source).not.toContain("$('#rpg_tracker_router_prompt').on('input'");
        expect(source).toContain('bindNativePromptResets(document)');
        const controls = readFileSync(new URL('../../../multihog/native-agent-configuration.js', import.meta.url), 'utf8');
        expect(controls).toContain("'rpg_tracker_router_prompt', 'routerSystemPromptTemplate', 'text'");
        expect(controls).toContain("'rpg_tracker_router_existing_npc_nudge', 'routerExistingNpcNudgeTemplate', 'text'");
        expect(controls).not.toContain('getSettings');
        const resets = readFileSync(new URL('../../../multihog/native-prompt-resets.js', import.meta.url), 'utf8');
        expect(resets).toContain("'rpg_tracker_router_btn_reset_prompt', 'agent'");
        expect(resets).not.toContain('saveSettings');
        const markup = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(markup).not.toMatch(/id="rpg_tracker_router_(agent_context_wrap|fragments_agent)"[^>]*display:none/);
    });

    it('saves RNG controls together with their derived d100 mode', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const controls = readFileSync(new URL('../../../multihog/native-agent-configuration.js', import.meta.url), 'utf8');
        expect(controls).toContain('editor.transform(RNG_FIELDS');
        expect(controls).toContain('rngConfigurationChange(values, intent)');
        expect(source).not.toContain('persistRngSettingsFields');
        expect(source).not.toContain('selectRngToolsFromMode');
    });

    it('saves General & Visuals controls by fields and externalizes panel media', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const visuals = source.slice(
            source.indexOf('// Panel background images (State Tracker'),
            source.indexOf("$('#rpg_tracker_pollinations_key').val('')", source.indexOf('// Panel background images (State Tracker')),
        );
        expect(visuals).not.toContain('saveSettings(');
        expect(visuals).toContain('bindPanelBackgroundControls({');
        expect(source).not.toContain('persistPanelBackgroundField');
        const controls = readFileSync(new URL('../../../multihog/native-agent-configuration.js', import.meta.url), 'utf8');
        expect(controls).toContain('imagePreferenceChange(values, { key, value })');
        expect(source).not.toContain("persistVisualSettingsFields(['portraitStoryLookback']");
        expect(source).not.toMatch(/applyLocationImageAutoMode|applyRealTimeModeBundle|syncPortraitLocationPromptForNpcToggle|syncLocationImageDependentUi/);
        const store = readFileSync(new URL('../src/state/sqlite-state-store.js', import.meta.url), 'utf8');
        expect(store).toContain('externalizePanelBackgroundImages(captured)');
        expect(store).not.toContain('externalizePanelBackgroundImages(runtimeSettings)');
        const connections = readFileSync(new URL('../../../multihog/connection-controls.js', import.meta.url), 'utf8');
        expect(connections).not.toContain('saveSettings(');
        expect(connections).toContain("[combat.profile, 'combatConnectionProfileId']");
        expect(connections).toContain("[combat.preset, 'combatCompletionPresetId']");
    });

    it('saves portrait and State Tracker prompt editors by owning fields', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/persistPromptSettingsFields|applyPortraitPromptPresetBundle|refreshPortraitPromptPresetsList/);
        const portraitLibrary = readFileSync(new URL('../../../multihog/portrait-prompt-library.js', import.meta.url), 'utf8');
        expect(portraitLibrary).toContain('commitNativePortraitPromptIntent');
        expect(portraitLibrary).not.toMatch(/getSettings|saveSettings|\.innerHTML\s*=/);
        expect(source).toContain('bindPortraitPromptLibrary(document)');
        expect(source).not.toContain('const fullReviewChk =');
        const trackerPrompts = readFileSync(new URL('../../../multihog/native-agent-configuration.js', import.meta.url), 'utf8');
        expect(trackerPrompts).toContain("'rpg_tracker_core_prompt', 'systemPromptTemplate', 'text'");
        expect(trackerPrompts).toContain("'rpg_tracker_user_prompt_suffix', 'userPromptSuffix', 'text'");
        expect(trackerPrompts).toContain('await flush()');
        expect(trackerPrompts).not.toContain('getSettings');
    });

    it('saves every connection drawer through the shared owning primitive writer', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const owner = readFileSync(new URL('../../../multihog/connection-preferences.js', import.meta.url), 'utf8');
        const ui = readFileSync(new URL('../../../multihog/connection-controls.js', import.meta.url), 'utf8');
        expect(source).toContain('bindConnectionControls(document)');
        expect(source).not.toContain('persistConnectionSettingsFields'); expect(source).not.toContain('bindFeatureConnectionSettings');
        expect(owner).toContain('await owned.save({ [intent.key]: intent.value })');
        expect(owner).toContain('await owned.transform(CONNECTION_PREFERENCE_FIELDS');
        expect(ui).not.toMatch(/getSettings|SillyTavern|saveSettingsFields/);
    });

    it('reads profile identities and preset names through the first-party catalog', () => {
        const client = readFileSync(new URL('../../../multihog/connection-catalog-client.js', import.meta.url), 'utf8');
        expect(client).toContain("'/api/multihog/connections/catalog'");
        expect(client).not.toMatch(/SillyTavern|getPresetManager|connectionManager/);
        const controls = readFileSync(new URL('../../../multihog/connection-controls.js', import.meta.url), 'utf8');
        expect(controls).toContain('AGENT_CONNECTION_SETUPS.map');
        expect(controls).toContain('owner.applyAll(applySource.value)');
        expect(controls).toContain('acknowledged = true; if (viewError) throw viewError; refresh(); notify(result)');
    });

    it('keeps connection choices free of provider credentials and old DOM adapters', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/tryBindConnectionProfileDropdown|bindCompletionPresetDropdown/);
        const definitions = readFileSync(new URL('../src/state/connection-setups.js', import.meta.url), 'utf8');
        expect(definitions).toContain("key: 'state_tracker'"); expect(definitions).toContain("key: 'lorebook_agent'");
        expect(definitions).not.toMatch(/OpenaiKey|ollamaUrl/);
    });

    it('persists layout, theme library, and font controls by visual field', () => {
        const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const appearance = source.slice(
            source.indexOf('        // Theme Select + Wizard'),
            source.indexOf('        // Initial order list refresh'),
        );
        expect(appearance).not.toContain('saveSettings(');
        const general = readFileSync(new URL('../../../multihog/general-configuration-contract.js', import.meta.url), 'utf8');
        expect(general).toContain("'panelLayoutMode', 'choice-button'");
        expect(appearance).toContain('await selectTrackerTheme(themeSelect.value)');
        expect(appearance).toContain('await saveThemeToLibrary(trimmedName, view, overwrite)');
        expect(appearance).not.toContain('settings.savedThemes');
        expect(appearance).not.toContain('settings.trackerTheme');
        expect(general).toContain("'fontSize', 'number', 8, 32, 13");
        expect(general).toContain("'agentFontSize', 'number', 8, 32, 13");
        expect(source).not.toContain("persistVisualSettingsFields(['fontSize']");
        expect(source).not.toContain("persistVisualSettingsFields(['panelLayoutMode']");
        expect(source).not.toContain('getSettings().narrativePacing');
        expect(source).not.toContain('fresh.customSysprompt =');
    });
});
