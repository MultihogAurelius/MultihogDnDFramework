import { callGenericPopup, POPUP_TYPE } from '../../../../../popup.js';
import { showCyoaSettingsPopup } from '../../../../../multihog/cyoa-settings-dialog.js';
import { refreshManagedMain } from '../../../../../multihog/main-prompt-runtime.js';
import { fileToDataUrl } from '../../../../../multihog/image-file.js';
import { showLorebookAgentDocumentation, showNarrativePacingExplanation, showQuestsHardcoreExplanation, showRngExplanation, showSettingsHelpPopup } from '../../../../../multihog/help-dialogs.js';
import { refreshRenderedView } from '../../../../../multihog/tracker-view.js';
import { sectionPages } from '../../../../../multihog/tracker-render-state.js';
import { bindQuickStartEvents } from '../../../quickstart.js';
import { handleCategorySettings } from '../../../ui-editors.js';
import { handleCharacterCreatorGenerate, showCharacterRollPanel } from '../../../character-creator.js';
import { openAdventureCompanion } from '../../../adventure-companion.js';
import { openSystemPromptControlRoom } from '../../../game-systems.js';
import { showPortraitSettingsMenu } from '../../../../../multihog/visual-settings-dialogs.js';
import { buildCombatAndSkillScalingHint, buildOnboardingActiveBlocks, buildOnboardingTimeHint, buildOnboardingXpHint, buildStartingGearHint } from '../../../constants.js';
import { blockToItems, getPageSize, loadBenchedExpanded, loadCollapsed, loadPartyCompact, parseMemoBlocks, saveActiveTab, saveBenchedExpanded, saveCollapsed, savePartyCompact } from '../../../renderer.js';
import { loadDetached, saveDetached } from '../../../../../multihog/detached-panel-state.js';
import { getCharacterCreationConnectionSettings } from '../../../character-creation-connection.js';
import { handleRecolor } from '../../../theme-manager.js';
import { bindNarrativePacing } from '../../../../../multihog/narrative-pacing-control.js';
import { bindCalendarConfiguration } from '../../../../../multihog/calendar-configuration.js';
import { refreshCampaignRecordsView } from './campaign-records-controller.js';
import { resetSceneView, syncAgentImmersionUi, refreshImmersionView } from './panel-scene-view.js';
import { pickGenreCharacterName } from '../../state/character-names.js';
import { bindOnboardingRng } from '../../../../../multihog/rng-mode-control.js';
import { bindNpcRelationshipBars, refreshNativeAgentConfiguration } from '../../../../../multihog/native-agent-configuration.js';
import { LOCATION_MAPPING_SECTION_TAG } from '../../state/section-enabled.js';
import { bindNarratorOptions } from '../../../../../multihog/narrator-options.js';
import { createFullViewControl, readSectionRenderType } from '../../../../../multihog/section-view-controls.js';
import { capturePortraitReferenceEditor } from '../../../portraits.js';
import { createDetachedPanel } from './detached-panel.js';
import { bindQuestArchiveDismissals } from '../../../../../multihog/quest-archive-control.js';
import { ensureCharacterSetupSession } from '../../../../../multihog/character-setup-client.js';
import { runOnboardingCharacter, createPlayerCardFromTracker } from '../../../../../multihog/onboarding-persona.js';
import { readCharacterCreationConfiguration, readCreatorPreferences } from '../../../../../multihog/character-creator-state.js';
import { saveCharacterCreatorValues } from '../../../../../multihog/character-creator-editor.js';
import { bindOnboardingPreferences } from '../../../../../multihog/onboarding-preferences.js';
import { openConnectionsModelsSettings, openSettingsOverlay, setSettingsDrawerOpen } from '../settings-overlay.js';

// Card selection is UI-only and belongs to this controller, not the app entrypoint.
let pillDeselectDocument = null;
function deselectPills(event) {
    if (!event.target.closest('.rt-unit-pill')) {
        document.querySelectorAll('.rt-unit-pill.active').forEach(unit => unit.classList.remove('active'));
    }
}

export function bindRenderedCardEvents(el, memo, isDetachedContext = false, onRefresh = null) {
    const _sectionPages = sectionPages;

    const refresh = onRefresh || refreshRenderedView;
    bindQuickStartEvents(el);

    const characterConnectionShortcut = el.querySelector('#rt-open-character-creation-connection-settings');
    if (characterConnectionShortcut && !characterConnectionShortcut._bound) {
        characterConnectionShortcut._bound = true;
        characterConnectionShortcut.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openConnectionsModelsSettings('character_creation');
        });
    }

    const otherWaysDrawer = el.querySelector('.rt-onboarding-other-drawer');
    const narratorDrawer = el.querySelector('.rt-onboarding-narrator-drawer');
    if (otherWaysDrawer && narratorDrawer && narratorDrawer.previousElementSibling !== otherWaysDrawer) {
        otherWaysDrawer.insertAdjacentElement('afterend', narratorDrawer);
    }
    el.querySelectorAll('.rt-onboarding-drawer-toggle').forEach(onboardingDrawerToggle => {
        const onboardingDrawer = onboardingDrawerToggle.closest('.rt-onboarding-drawer');
        if (!onboardingDrawer || onboardingDrawerToggle._bound) return;
        onboardingDrawerToggle._bound = true;
        onboardingDrawerToggle.addEventListener('click', () => {
            const isOpen = onboardingDrawer.classList.toggle('is-open');
            onboardingDrawerToggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
        });
    });

    const openChatBtn = el.querySelector('#rt-onboarding-open-chat');
    if (openChatBtn && !openChatBtn._bound) {
        openChatBtn._bound = true;
        openChatBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openAdventureCompanion();
        });
    }

    const openControlRoomBtn = el.querySelector('#rt-onboarding-open-control-room');
    if (openControlRoomBtn && !openControlRoomBtn._bound) {
        openControlRoomBtn._bound = true;
        openControlRoomBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            void openSystemPromptControlRoom();
        });
    }

    el.querySelectorAll('.rt-onboarding-open-summaryception').forEach(btn => {
        if (btn._bound) return;
        btn._bound = true;
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const extensionsDrawer = document.getElementById('rm_extensions_block');
            if (extensionsDrawer && !extensionsDrawer.classList.contains('openDrawer')) {
                document.querySelector('#extensions-settings-button .drawer-toggle')?.click();
            }
            const scRootToggle = document.querySelector('.sc-settings > .inline-drawer > .inline-drawer-toggle');
            if (scRootToggle?.querySelector('.inline-drawer-icon.down')) {
                scRootToggle.click();
            }
            const connDrawer = document.getElementById('summaryception_connection_settings')?.closest('.inline-drawer');
            const connToggle = connDrawer?.querySelector(':scope > .inline-drawer-toggle');
            if (connToggle?.querySelector('.inline-drawer-icon.down')) {
                connToggle.click();
            }
            const connTarget = document.getElementById('summaryception_connection_settings');
            if (connTarget) {
                connTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
        });
    });

    const openWorldProgBtn = el.querySelector('#rt-onboarding-open-worldprog');
    if (openWorldProgBtn && !openWorldProgBtn._bound) {
        openWorldProgBtn._bound = true;
        openWorldProgBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openSettingsOverlay('worldprog');
        });
    }

    const openApiConnectionsBtn = el.querySelector('#rt-onboarding-open-api-connections');
    if (openApiConnectionsBtn && !openApiConnectionsBtn._bound) {
        openApiConnectionsBtn._bound = true;
        openApiConnectionsBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const apiDrawer = document.getElementById('rm_api_block');
            if (apiDrawer && !apiDrawer.classList.contains('openDrawer')) {
                document.querySelector('#sys-settings-button .drawer-toggle')?.click();
            }
        });
    }

    const openConnectionsBtn = el.querySelector('#rt-onboarding-open-connections');
    if (openConnectionsBtn && !openConnectionsBtn._bound) {
        openConnectionsBtn._bound = true;
        openConnectionsBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openConnectionsModelsSettings();
        });
    }

    const openImageSettingsBtn = el.querySelector('#rt-onboarding-open-image-settings');
    if (openImageSettingsBtn && !openImageSettingsBtn._bound) {
        openImageSettingsBtn._bound = true;
        openImageSettingsBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            openSettingsOverlay('general');
            const portraitBlock = document.getElementById('rpg_portrait_config_block');
            setSettingsDrawerOpen(portraitBlock?.closest('.inline-drawer'));
            portraitBlock?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        });
    }

    const openAiConfigBtn = el.querySelector('#rt-onboarding-open-ai-config');
    if (openAiConfigBtn && !openAiConfigBtn._bound) {
        openAiConfigBtn._bound = true;
        openAiConfigBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const aiDrawer = document.querySelector('#ai-config-button .drawer-content');
            if (aiDrawer && !aiDrawer.classList.contains('openDrawer')) {
                document.querySelector('#ai-config-button .drawer-toggle')?.click();
            }
        });
    }

    // The onboarding panel is rendered dynamically, after the static settings
    // controls have been bound. Route its CYOA cog through the popup hook instead.
    const onboardingCyoaSettingsBtn = el.querySelector('#rt_onboarding_cyoa_settings_btn');
    if (onboardingCyoaSettingsBtn && !onboardingCyoaSettingsBtn._bound) {
        onboardingCyoaSettingsBtn._bound = true;
        onboardingCyoaSettingsBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            showCyoaSettingsPopup();
        });
    }

    // Genre tab toggle listener & persistent preference save
    const genreSelect = el.querySelector('#rt-onboarding-genre');
    const onboardingRollNameBtn = /** @type {HTMLButtonElement|null} */ (el.querySelector('#rt-onboarding-roll-name'));
    const onboardingRolledName = /** @type {HTMLInputElement|null} */ (el.querySelector('#rt-onboarding-rolled-name'));
    const onboardingNameHint = /** @type {HTMLElement|null} */ (el.querySelector('#rt-onboarding-name-hint'));
    let selectedOnboardingName = onboardingRolledName?.value?.trim() || '';

    const setNameRequiredButtonsEnabled = (enabled) => {
        el.querySelectorAll('.rt-random-char-btn[data-name-required="true"]').forEach(button => {
            const btnEl = /** @type {HTMLButtonElement} */ (button);
            btnEl.disabled = !enabled;
            btnEl.title = enabled ? '' : 'Roll or enter a character name first';
        });
    };
    const setOnboardingButtonsBusy = (busy) => {
        el.querySelectorAll('.rt-random-char-btn').forEach(button => {
            const btnEl = /** @type {HTMLButtonElement} */ (button);
            btnEl.classList.toggle('is-busy', busy);
            btnEl.disabled = busy ? true : (btnEl.dataset.nameRequired === 'true' ? !selectedOnboardingName : false);
        });
    };
    const clearOnboardingName = () => {
        selectedOnboardingName = '';
        if (onboardingRolledName) onboardingRolledName.value = '';
        if (onboardingNameHint) onboardingNameHint.textContent = 'Roll or enter a name to create your character.';
        setNameRequiredButtonsEnabled(false);
    };
    if (selectedOnboardingName) {
        if (onboardingNameHint) onboardingNameHint.textContent = 'Edit the name, roll again, or select Create Character.';
        setNameRequiredButtonsEnabled(true);
    } else {
        setNameRequiredButtonsEnabled(false);
    }

    bindOnboardingPreferences(el, { onGenreChanged: clearOnboardingName });
    onboardingRollNameBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const genre = genreSelect?.value || readCreatorPreferences(['onboardingGenre']).onboardingGenre || 'fantasy';
        selectedOnboardingName = pickGenreCharacterName(genre);
        if (onboardingRolledName) onboardingRolledName.value = selectedOnboardingName;
        if (onboardingNameHint) onboardingNameHint.textContent = 'Edit the name, roll again, or select Create Character.';
        setNameRequiredButtonsEnabled(true);
    });
    onboardingRolledName?.addEventListener('input', () => {
        selectedOnboardingName = onboardingRolledName.value.trim();
        if (onboardingNameHint) {
            onboardingNameHint.textContent = selectedOnboardingName
                ? 'Edit the name, roll again, or select Create Character.'
                : 'Roll or enter a name to create your character.';
        }
        setNameRequiredButtonsEnabled(!!selectedOnboardingName);
    });

    bindCalendarConfiguration(el);


    // Character Creator / onboarding ? help icons — tap opens popup (hover title still works on desktop)
    if (!el._crHelpDelegated) {
        el._crHelpDelegated = true;
        const helpSelector = '.rt-cr-help-icon[title]';
        const openCrHelp = (icon) => {
            const msg = icon.getAttribute('title');
            if (msg) void showSettingsHelpPopup(msg);
        };
        el.addEventListener('click', (e) => {
            const icon = e.target instanceof Element ? e.target.closest(helpSelector) : null;
            if (!icon || !el.contains(icon)) return;
            e.preventDefault();
            e.stopPropagation();
            openCrHelp(icon);
        });
        el.addEventListener('keydown', (e) => {
            const icon = e.target instanceof Element ? e.target.closest(helpSelector) : null;
            if (!icon || !el.contains(icon)) return;
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            e.stopPropagation();
            openCrHelp(icon);
        });
    }
    el.querySelectorAll('.rt-cr-help-icon[title]').forEach(icon => {
        icon.setAttribute('role', 'button');
        icon.setAttribute('tabindex', '0');
        icon.setAttribute('aria-label', 'Show help');
    });

    // Character Creator Generate — delegated so clicks survive refreshRenderedView innerHTML swaps
    if (!el._crGenerateDelegated) {
        el._crGenerateDelegated = true;
        el.addEventListener('click', (e) => {
            const target = /** @type {HTMLElement|null} */ (e.target instanceof Element ? e.target.closest('#rt-cr-generate-btn') : null);
            if (!target || /** @type {HTMLButtonElement} */ (target).disabled) return;
            const emptyEl = el.querySelector('.rt-empty');
            if (!emptyEl) return;
            e.preventDefault();
            handleCharacterCreatorGenerate(emptyEl);
        });
    }

    el.querySelectorAll('.rt-random-char-btn').forEach(btn => {
        const generate = async () => {
            if (btn.disabled) return;
            const archetype = btn.dataset.archetype;
            if (archetype === 'char_roll') {
                showCharacterRollPanel(el);
                return;
            }
            const selectedName = selectedOnboardingName;
            if (!selectedName) {
                toastr.info('Roll a character name before generating.', 'RPG Tracker');
                return;
            }
            const source = el.querySelector('.rt-empty') || el;
            const customInstructions = el.querySelector('#rt-onboarding-custom-instructions')?.value.trim() || '';
            if (archetype === 'custom' && !customInstructions) {
                toastr.warning('Please enter custom setting/character instructions first.', 'RPG Tracker');
                return;
            }
            const preferences = readCreatorPreferences(['onboardingGenre', 'onboardingLevel', 'onboardingGearTier']);
            const genre = genreSelect?.value || preferences.onboardingGenre || 'fantasy';
            const levelSelectEl = el.querySelector('#rt-starting-level');
            const levelRawVal = String(levelSelectEl?.value ?? preferences.onboardingLevel ?? 1);
            const noLevel = levelRawVal === 'none';
            const level = noLevel ? null : (parseInt(levelRawVal, 10) || 1);
            const gearTierEl = /** @type {HTMLSelectElement|null} */ (el.querySelector('#rt-onboarding-gear-tier'));
            const gearTier = gearTierEl?.value || preferences.onboardingGearTier || 'auto';
            setOnboardingButtonsBusy(true);
            const setupSession = await ensureCharacterSetupSession({ genre, prepare: () => saveCharacterCreatorValues(el, {
                onboardingLevel: noLevel ? 'none' : level, onboardingGearTier: gearTier,
            }) });
            setupSession.assertCurrent();
            const creation = readCharacterCreationConfiguration();

            // Time/date format and initial date are already the single source of truth
            // (kept in sync by setUseDdMmYyFormat/setUseDate24hTime/setInitialDateValue) —
            // just read them directly instead of re-deriving from a specific widget.
            const isCalendar = !!creation.useDdMmYyFormat;
            const startDateVal = isCalendar
                ? (creation.initialDate && creation.initialDate !== 'Day 1' ? creation.initialDate : '01/01/2026')
                : 'Day 1';
            const selectedNameInstruction = ` The character's name MUST be "${selectedName}" exactly.`;
            // Gate optional blocks on enabled modules
            const _mods = creation.modules || {};
            const _hasXp        = !!_mods['xp'];
            const _hasTime      = !!_mods['time'];
            const _hasInventory = !!_mods['inventory'];
            const _hasAbilities = !!_mods['abilities'];
            const _hasSpells    = !!_mods['spells'];

            const levelPrefix = noLevel
                ? `LEVEL SYSTEM: This character creation system does not use numeric character levels. Do NOT invent, assign, or output a level number, an [XP] block, or any D&D-style level indicator — balance the character using the setting's own internal logic instead.`
                : _hasXp
                    ? `STARTING LEVEL: ${level} (mandatory — the character MUST be exactly Level ${level}).`
                    : `STARTING LEVEL: ${level} (mandatory — the character MUST be exactly Level ${level}; scale/adjust HP, stats, saves, capabilities, and gear (everything a character of that level might have) to Level ${level} accordingly, but do NOT output an [XP] block as it is disabled).`;

            const xpHint = (_hasXp && !noLevel) ? buildOnboardingXpHint(level) : '';
            const TIME_FORMAT_HINT = _hasTime ? buildOnboardingTimeHint(startDateVal, creation.initialTime || '08:00 AM') : '';
            const magicGearHint = buildStartingGearHint(noLevel ? 1 : level, creation.onboardingGenre || 'fantasy', _hasInventory, gearTier);
            const combatSkillHint = creation.onboardingUseCombatScalingGuide !== false ? buildCombatAndSkillScalingHint() : '';
            // Fixed quick-roll archetype templates (magic/melee/rogue/etc.) below hardcode
            // "Level N" in their own copy — substitute a neutral filler level for them when
            // "no levels" was chosen so they don't render "Level null". Custom
            // (the freeform, user-directed paths) fully honor noLevel further below instead.
            const templateLevel = noLevel ? 1 : level;

            const _activeBlocks = buildOnboardingActiveBlocks(creation);
            const _blockListStr  = _activeBlocks.join(', ');
            const _closingTags   = _activeBlocks.map(b => `[/${b}]`).join(', ');

            const labels = {
                magic: '✨ Casting...',
                melee: '⚔️ Training...',
                rogue: '🗡️ Sneaking...',
                professional: '💼 Analyzing...',
                survivor: '🏃 Surviving...',
                scholar: '🧠 Researching...',
                scifi_pilot: '🚀 Piloting...',
                scifi_engineer: '🤖 Engineering...',
                scifi_marine: '🔫 Deploying...',
                horror_investigator: '🕵️ Investigating...',
                horror_occultist: '👻 Summoning...',
                horror_survivor: '🔪 Enduring...',
                custom: '⚙️ Customizing...',
                char_roll: '🎲 Rolling...'
            };

            // CRITICAL: Do NOT hardcode an example [CHARACTER] stat block here. The real,
            // possibly user-customized field format for every active module (including
            // [CHARACTER]) is already present in the system prompt via buildModulesInstructionText().
            // A hardcoded example would compete with — and can override — that real format
            // (e.g. forcing BAB/Attr/Saves onto a homebrew system that doesn't use them).
            const CHARACTER_FORMAT_HINT = `\n\nCRITICAL TAG WRAPPING RULE: Every block you output MUST be enclosed in matching opening and closing tags. You must output the closing tag for every block (${_closingTags}).\nCRITICAL PARTY RULE: Do NOT output a [PARTY] block under any circumstances unless explicitly instructed.\nCRITICAL QUESTS RULE: Do NOT add quests or output a [QUESTS] block under any circumstances unless explicitly instructed.\nCRITICAL FORMAT RULE: Follow the exact [CHARACTER]${_hasInventory ? '/[INVENTORY]' : ''}${_hasAbilities ? '/[ABILITIES]' : ''} field format, structure, and terminology defined in the module instructions provided in this system prompt — do not invent, omit, rename, or substitute fields, and do not fall back to a generic D&D template if the defined format differs from one.`;


            const REALISTIC_HINT = `\n\nCRITICAL REALISM RULE: This is a realistic/non-fantasy setting.
- Do NOT output a [SPELLS] block under any circumstances. Avoid all magic, spells, or magical powers.
- Avoid D&D classes (e.g. do NOT label them as Bard, Rogue, Fighter, Wizard, etc.) and fantasy races. Keep them as a realistic human.
- Use realistic modern/historical currency (e.g. $, USD, GBP, or simple cash/money) instead of GP/SP/CP.
- Wing it and homebrew modern capabilities: adapt attributes, saves, gear, and skills to fit a realistic setting. Keep items, weapons, and tools realistic (no fantasy or magical weapons).
- Firearms: when writing new gear/NPC/loot stats (not mid-scene conversion), damage ~2–3× D&D/PF firearm tables; common sense by type/caliber. Attack bonuses normal — only damage scales.`;

            const SCIFI_HINT = `\n\nCRITICAL SCI-FI RULE: This is a science-fiction setting.
- Do NOT output a [SPELLS] block. Avoid D&D classes and fantasy races.
- Use futuristic sci-fi gear (energy weapons, cybernetics, powered armor, starship equipment) instead of medieval fantasy gear.
- Use a sci-fi currency (e.g. Credits) instead of GP/SP/CP.
- Wing it and homebrew futuristic capabilities: adapt attributes, saves, gear, and skills to fit a sci-fi setting.`;

            const HORROR_HINT = `\n\nCRITICAL HORROR RULE: This is a horror/occult setting.
- Do NOT output a [SPELLS] block; represent any occult rituals or supernatural resistances as entries in [ABILITIES] instead.
- Avoid D&D classes and fantasy races. Keep the character grounded and vulnerable — horror characters are not superheroes.
- Use realistic modern/historical currency instead of GP/SP/CP.
- Wing it and homebrew fitting capabilities: adapt attributes, saves, gear, and skills for a tense horror survival setting.
- Firearms (if any): when writing new gear/NPC/loot stats (not mid-scene conversion), damage ~2–3× D&D/PF firearm tables; common sense by type/caliber. Attack bonuses normal — only damage scales.`;

            const prompts = {
                magic:            `${levelPrefix} Generate a random Level ${templateLevel} D&D Magic User (Wizard, Sorcerer, or Warlock). Give them a random fantasy name (do NOT use {{user}}). Output ${_blockListStr} blocks${_hasSpells ? " (using 'Cantrips:' for level 0 spells)" : ''}. Include appropriate${_hasSpells ? ' spells,' : ''} items, and attributes consistent with Level ${templateLevel}.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${magicGearHint}`,
                melee:            `${levelPrefix} Generate a random Level ${templateLevel} D&D Melee Fighter (Fighter, Barbarian, or Paladin). Give them a random fantasy name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on high physical attributes, heavy armor, and signature weapons consistent with Level ${templateLevel}.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${magicGearHint}`,
                rogue:            `${levelPrefix} Generate a random Level ${templateLevel} D&D Rogue or Thief-style character. Give them a random fantasy name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on high Dexterity, stealth-related equipment, and class features consistent with Level ${templateLevel}.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${magicGearHint}`,
                professional:     `${levelPrefix} Generate a random Level ${templateLevel} modern professional/specialist character. Give them a realistic name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on specialized professional skills, modern gear, and attributes consistent with a Level ${templateLevel} specialist.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${REALISTIC_HINT}`,
                survivor:         `${levelPrefix} Generate a random Level ${templateLevel} survivor character. Give them a realistic name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on physical resilience, survival/scavenged gear, and attributes consistent with a Level ${templateLevel} survivor.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${REALISTIC_HINT}`,
                scholar:          `${levelPrefix} Generate a random Level ${templateLevel} intellectual/scholar character. Give them a realistic name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on intelligence, knowledge-based traits, research tools/gear, and attributes consistent with an intellectual Level ${templateLevel} scholar.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${REALISTIC_HINT}`,
                scifi_pilot:      `${levelPrefix} Generate a random Level ${templateLevel} sci-fi pilot/ace character. Give them a realistic or sci-fi-style name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on piloting skills, a signature ship/vehicle callsign, and sidearm/survival gear consistent with Level ${templateLevel}.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${SCIFI_HINT}`,
                scifi_engineer:   `${levelPrefix} Generate a random Level ${templateLevel} sci-fi engineer/technician character. Give them a realistic or sci-fi-style name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on technical skills, tools/gadgets, and gear consistent with a Level ${templateLevel} engineer.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${SCIFI_HINT}`,
                scifi_marine:     `${levelPrefix} Generate a random Level ${templateLevel} sci-fi combat marine/soldier character. Give them a realistic or sci-fi-style name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on combat training, powered armor or tactical gear, and weaponry consistent with a Level ${templateLevel} marine.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${SCIFI_HINT}`,
                horror_investigator: `${levelPrefix} Generate a random Level ${templateLevel} horror investigator character. Give them a realistic name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on investigative skills, mundane gear, and a fraying grip on sanity consistent with Level ${templateLevel}.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${HORROR_HINT}`,
                horror_occultist: `${levelPrefix} Generate a random Level ${templateLevel} occultist character with forbidden knowledge. Give them a realistic name (do NOT use {{user}}). Output ${_blockListStr} blocks.${_hasAbilities ? ' Represent any ritual or occult knowledge as entries in [ABILITIES] rather than spells,' : ''} consistent with Level ${templateLevel}.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${HORROR_HINT}`,
                horror_survivor:  `${levelPrefix} Generate a random Level ${templateLevel} horror survivor character. Give them a realistic name (do NOT use {{user}}). Output ${_blockListStr} blocks. Focus on resourcefulness, improvised weapons/tools, and fragile but resilient stats consistent with Level ${templateLevel}.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${HORROR_HINT}`
            };

            // ── Custom archetype: freeform character based entirely on custom instructions ──
            if (archetype === 'custom') {
                btn.textContent = labels.custom;
                let customPrompt = noLevel
                    ? `${levelPrefix} Generate a character based entirely on these custom instructions: "${customInstructions}".${selectedNameInstruction} Output ${_blockListStr} blocks${_hasSpells ? " (and [SPELLS] if appropriate for the class, using 'Cantrips:' for level 0 spells)" : ''}. Adapt all attributes, skills, saves, descriptions, and gear to match the setting and instructions perfectly — do not invent a numeric level.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${magicGearHint}`
                    : `${levelPrefix} Generate a random Level ${level} character based entirely on these custom instructions: "${customInstructions}".${selectedNameInstruction} Output ${_blockListStr} blocks${_hasSpells ? " (and [SPELLS] if appropriate for the class, using 'Cantrips:' for level 0 spells)" : ''}. Adapt all attributes, skills, saves, descriptions, and gear to match the setting and instructions perfectly.${CHARACTER_FORMAT_HINT}${xpHint}${TIME_FORMAT_HINT}${magicGearHint}`;
                if (isCalendar) {
                    customPrompt += `\n\nCRITICAL REALISM RULE: This is a realistic/non-fantasy setting. Do NOT output a [SPELLS] block. Use realistic modern/historical currencies instead of GP/SP/CP. Firearms on new gear/NPCs/loot: damage ~2–3× D&D/PF norms by common sense; attack bonuses unchanged (not mid-scene conversion).`;
                }
                try {
                    const personaHints = `\n\n--- PLAYER PREFERENCES & HINTS ---\nAdditional: ${customInstructions}\n`;
                    await runOnboardingCharacter(source, customPrompt + combatSkillHint, personaHints, {
                        session: setupSession, genre, characterName: selectedName, connectionSettings: getCharacterCreationConnectionSettings(),
                    });
                } finally {
                    setOnboardingButtonsBusy(false);
                    btn.textContent = '⚙️ Custom';
                }
                return;
            }

            btn.textContent = labels[archetype] || '🎲 Rolling...';
            let promptText = prompts[archetype] + selectedNameInstruction;
            if (customInstructions) {
                promptText += `\n\nAdditional setting/instruction constraints: ${customInstructions}. Adapt the name, attributes, description, gear, and spells (if any) to match this setting/instruction perfectly.`;
            }
            try {
                const personaHints = customInstructions
                    ? `\n\n--- PLAYER PREFERENCES & HINTS ---\nAdditional: ${customInstructions}\n`
                    : '';
                await runOnboardingCharacter(source, promptText + combatSkillHint, personaHints, {
                    session: setupSession, genre, characterName: selectedName, connectionSettings: getCharacterCreationConnectionSettings(),
                });
            } finally {
                setOnboardingButtonsBusy(false);
            }
        };
        btn.addEventListener('click', () => {
            void generate().catch(error => {
                console.error('[Multihog] Onboarding failed:', error);
                if (el.isConnected && error.code !== 'CHARACTER_SETUP_DETACHED' && error.name !== 'AbortError') toastr.error(error.message, 'Character setup failed');
            }).finally(() => setOnboardingButtonsBusy(false));
        });
    });

    el.querySelectorAll('[data-recolor-id]').forEach(wrap => {
        wrap.addEventListener('click', (e) => {
            e.stopPropagation();
            handleRecolor(wrap.dataset.recolorId, wrap.dataset.recolorCurrent, wrap, { onRefresh: refresh });
        });
    });

    // RNG Help Popup Trigger
    el.querySelectorAll('.rt-rng-help-icon').forEach(icon => {
        icon.addEventListener('click', (e) => {
            e.stopPropagation();
            showRngExplanation();
        });
    });

    // Lorebook Agent Documentation (settings + onboarding)
    el.querySelectorAll('.rt-lorebook-agent-docs-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            showLorebookAgentDocumentation();
        });
    });

    // Hardcore Help Popup Triggers
    el.querySelectorAll('.rt-quests-hardcore-help').forEach(icon => {
        icon.addEventListener('click', (e) => {
            e.stopPropagation();
            showQuestsHardcoreExplanation();
        });
    });

    bindNarratorOptions(el, { onSaved: async (key, result, isCurrent) => {
        if (!result.chatId) return;
        if (key === LOCATION_MAPPING_SECTION_TAG) {
            resetSceneView();
            syncAgentImmersionUi();
            await refreshImmersionView();
            if (!isCurrent()) return;
        }
        refresh();
    } });

    bindOnboardingRng(el);


    el.querySelectorAll('.rt-narrative-pacing-help').forEach(button => {
        if (button._bound) return;
        button._bound = true;
        button.addEventListener('click', (e) => {
            e.stopPropagation();
            showNarrativePacingExplanation();
        });
    });

    bindNarrativePacing(el);

    bindNpcRelationshipBars(el.querySelector('#rt_onboarding_mod_npc_rel_bars'));
    refreshNativeAgentConfiguration();

    // Apply System Prompt button (onboarding) — same logic as settings panel "Update Main Sysprompt"
    const onboardingBtnApply = el.querySelector('#rt_onboarding_btn_update_sysprompt');
    if (onboardingBtnApply) {
        onboardingBtnApply.addEventListener('click', async () => {
            await refreshManagedMain();
            toastr['success']('System prompt applied! \u2705', 'RPG Tracker');
        });
    }

    bindQuestArchiveDismissals(el, {
        refresh,
        report: error => {
            console.error('[Multihog] Could not save quest dismissal:', error);
            toastr.error(error.message, 'Quest dismissal failed');
        },
    });

    el.querySelectorAll('.rt-section-header').forEach(header => {
        // Unbind to prevent duplicate listeners
        const oldHeader = header;
        const newHeader = oldHeader.cloneNode(true);
        oldHeader.parentNode.replaceChild(newHeader, oldHeader);

        newHeader.addEventListener('click', (e) => {
            // Prevent toggle if clicking on a button
            if (e.target.closest('button')) return;
            const tag = newHeader.dataset.tag;
            if (!tag) return;
            const col = loadCollapsed();
            if (col.has(tag)) col.delete(tag); else col.add(tag);
            saveCollapsed(col);
            refresh();
        });
    });

    el.querySelectorAll('.rt-page-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const tag = btn.dataset.tag;
            const dir = parseInt(btn.dataset.dir);
            if (!tag) return;
            const curBlocks = parseMemoBlocks(memo);
            const items = blockToItems(tag, curBlocks[tag] ?? '');

            const renderType = readSectionRenderType(tag);
            const localPageSize = getPageSize(renderType);

            const totalPages = Math.ceil(items.length / localPageSize);
            const cur = _sectionPages[tag] ?? 0;
            _sectionPages[tag] = Math.max(0, Math.min(totalPages - 1, cur + dir));
            refresh();
        });
    });

    const fullViewButtons = [...el.querySelectorAll('.rt-fullview-btn')];
    const fullView = fullViewButtons.length ? createFullViewControl() : null;
    fullViewButtons.forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const tag = btn.dataset.tag; if (!tag || btn.disabled) return;
            btn.disabled = true;
            try { await fullView.toggle(tag); if (fullView.isCurrent()) refresh(); }
            catch (error) { if (fullView.isCurrent()) toastr.error(error.message, 'Section view was not saved'); }
            finally { if (btn.isConnected) btn.disabled = false; }
        });
    });

    el.querySelectorAll('.rt-party-compact-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            savePartyCompact(!loadPartyCompact());
            refresh();
        });
    });

    el.querySelectorAll('.rt-char-to-persona-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            e.preventDefault();
            if (btn.disabled) return;
            const prev = btn.dataset.idleLabel || btn.textContent.trim() || 'Create PC Card';
            btn.dataset.idleLabel = prev;
            btn.disabled = true;
            btn.textContent = 'Creating…';
            try {
                await createPlayerCardFromTracker();
            } catch (error) {
                if (btn.isConnected) toastr.error(error.message, 'Player Card was not created');
            } finally {
                btn.disabled = false;
                btn.textContent = prev;
            }
        });
    });

    if (!isDetachedContext) {
        el.querySelectorAll('.rt-detach-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const tag = btn.dataset.tag;
                if (!tag) return;
                const detached = loadDetached();
                createDetachedPanel(tag, { refresh });
                detached.add(tag);
                saveDetached(detached);
                refresh();
            });
        });

        el.querySelectorAll('.rt-reattach-btn-inline').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const tag = btn.dataset.tag;
                if (!tag) return;
                const detached = loadDetached();
                detached.delete(tag);
                saveDetached(detached);
                const panel = document.getElementById(`rt-detached-panel-${tag}`);
                if (panel) panel.remove();
                refresh();
            });
        });
    }

    el.querySelectorAll('.rt-category-settings-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            handleCategorySettings(btn.dataset.tag, btn);
        });
    });

    // ── Tab Mode: tab strip, vitals-strip jump, swipe ──
    //
    // Deliberately NOT touching scrollTop anywhere here. Any programmatic scroll on tab
    // switch (even a "helpful" one) reads as a jarring auto-scroll/bounce, forcing the
    // user to re-locate the content with their eyes every time. Instead, the scrollable
    // area is padded (see .rt-tabmode-wrap / .rt-tabmode-content in style.css) with
    // enough extra room below the content that the browser practically never needs to
    // clamp scrollTop when a shorter tab is selected — so whatever position the user
    // parked the viewport at stays exactly where it is across tab switches.
    el.querySelectorAll('.rt-tab-btn[data-tag]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const tag = btn.dataset.tag;
            if (!tag) return;
            saveActiveTab(tag);
            refresh();
        });
    });

    el.querySelectorAll('.rt-vitals-member[data-jump-tag]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const tag = btn.dataset.jumpTag;
            if (!tag) return;
            saveActiveTab(tag);
            refresh();
        });
    });

    // Benched Party camp-roster chips: click toggles that one member's inline expand
    // (full stat card accordion) — independent of the panel-level collapse above.
    el.querySelectorAll('.rt-benched-chip[data-benched-toggle]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const name = btn.dataset.benchedToggle;
            if (!name) return;
            const expanded = loadBenchedExpanded();
            if (expanded.has(name)) expanded.delete(name); else expanded.add(name);
            saveBenchedExpanded(expanded);
            refresh();
        });
    });

    // Swipe left/right on the active tab's content pane to move to the adjacent tab (touch devices)
    const tabModeWrap = el.querySelector('.rt-tabmode-wrap');
    const tabModeContent = el.querySelector('.rt-tabmode-content');
    if (tabModeWrap && tabModeContent) {
        const tabOrder = (tabModeWrap.dataset.tabOrder || '').split(',').filter(Boolean);
        let touchStartX = 0, touchStartY = 0;
        tabModeContent.addEventListener('touchstart', (e) => {
            if (e.touches.length !== 1) return;
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
        }, { passive: true });
        tabModeContent.addEventListener('touchend', (e) => {
            if (!tabOrder.length) return;
            const touch = e.changedTouches[0];
            const dx = touch.clientX - touchStartX;
            const dy = touch.clientY - touchStartY;
            // Require a mostly-horizontal swipe of at least 50px to avoid hijacking vertical scrolling
            if (Math.abs(dx) < 50 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
            const activeTag = tabModeContent.dataset.activeTag;
            const idx = tabOrder.indexOf(activeTag);
            if (idx === -1) return;
            const nextIdx = dx < 0 ? Math.min(tabOrder.length - 1, idx + 1) : Math.max(0, idx - 1);
            if (nextIdx === idx) return;
            saveActiveTab(tabOrder[nextIdx]);
            refresh();
        }, { passive: true });
    }

    // Add toggle behavior for Unit Pills (Traits/Abilities)
    el.querySelectorAll('.rt-unit-pill').forEach(unit => {
        unit.addEventListener('click', (e) => {
            e.stopPropagation();
            // Toggle active class to show/hide description
            const wasActive = unit.classList.contains('active');
            // Close others first for a clean experience
            el.querySelectorAll('.rt-unit-pill.active').forEach(u => u.classList.remove('active'));
            if (!wasActive) unit.classList.add('active');
        });
    });

    // Global deselect when clicking anything else
    if (pillDeselectDocument !== document) {
        pillDeselectDocument?.removeEventListener('click', deselectPills);
        document.addEventListener('click', deselectPills);
        pillDeselectDocument = document;
    }

    // ── Portrait drag-drop and click handlers ─────────────────────────────────
    el.querySelectorAll('.rt-entity-portrait-container').forEach(container => {
        const entityName = container.closest('.rt-entity-container')?.dataset?.entityName || '';
        if (!entityName) return;
        const owner = container.closest('.rt-entity-container');
        const actorId = owner?.dataset.actorId;
        const kind = owner?.dataset.visualKind;
        const capture = () => {
            const selector = actorId ? { kind: 'actor', actorId }
                : kind === 'player' ? { kind: 'player' }
                    : { kind: 'character', label: entityName };
            return capturePortraitReferenceEditor(entityName, selector);
        };

        const localApply = async (editor, src) => {
            await editor.apply(src);
            refresh();
            void refreshCampaignRecordsView().catch(() => { });
        };

        container.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
            container.classList.add('dragover');
        });

        container.addEventListener('dragleave', (e) => {
            e.stopPropagation();
            container.classList.remove('dragover');
        });

        container.addEventListener('drop', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            container.classList.remove('dragover');
            const file = e.dataTransfer?.files?.[0];
            if (file && file.type.startsWith('image/')) {
                try {
                    const editor = capture();
                    const dataUrl = await fileToDataUrl(file);
                    const cropped = await callGenericPopup(
                        'Set the crop position of the portrait',
                        POPUP_TYPE.CROP,
                        '',
                        { cropImage: dataUrl, cropAspect: 1 }
                    );
                    if (cropped) {
                        await localApply(editor, cropped);
                    }
                } catch (err) {
                    console.error(err);
                    toastr['warning']('Portrait was not saved: ' + err.message, 'Multihog');
                }
                return;
            }
            const url = e.dataTransfer?.getData('text/plain')?.trim();
            if (url && /^https?:\/\//i.test(url)) {
                try { await localApply(capture(), url); }
                catch (error) { toastr['error']('Portrait was not saved: ' + error.message, 'Multihog'); }
            } else {
                toastr['warning']('Drop an image file or drag an image URL from a browser.', 'RPG Tracker');
            }
        });

        container.addEventListener('click', async (e) => {
            e.stopPropagation();
            try {
                await showPortraitSettingsMenu(entityName, refresh, null, { actorId, kind });
            } catch (error) { toastr['error'](error.message, 'Multihog'); }
        });

    });
}
