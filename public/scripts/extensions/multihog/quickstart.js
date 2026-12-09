import { refreshManagedMain } from '../../multihog/main-prompt-runtime.js';
import { readCreatorPreferences } from '../../multihog/character-creator-state.js';
import { saveCharacterCreatorValues } from '../../multihog/character-creator-editor.js';
import { captureCharacterSetupSession } from '../../multihog/character-setup-client.js';
import {
    getArchetypesForGenre,
    generateQuickStartCharacter,
    generatePersonaBio,
    addPlayerCardToLorebookAgent,
    activateSillyTavernPersona,
} from './character-creator.js';
import { flushStateSaves } from './src/state/sqlite-state-store.js';
import { pickGenreCharacterName } from './src/state/character-names.js';
import { submitUserMessage } from '../../chat-submission-service.js';
import { refreshPromptConfigurationViews } from '../../multihog/prompt-configuration-views.js';
import {
    buildInstantActionOpeningMessage,
    buildInstantActionPromptSection,
    extractInstantActionLevel,
    normalizeInstantActionInstructions,
    resolveInstantActionPlayerCardWords,
    resolveInstantActionStartingLevel,
} from './src/state/instant-action-instructions.js';

/** @type {boolean} */
let _quickStartRunning = false;

const GENRE_LABELS = {
    fantasy: 'Fantasy',
    realistic: 'Modern',
    scifi: 'Sci-Fi',
    horror: 'Horror',
};

/**
 * @param {Uint32Array} [buf]
 * @returns {number} 0..1
 */
function secureRandom() {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] / (0xFFFFFFFF + 1);
}

/**
 * @param {string[]} list
 * @returns {string}
 */
function pickRandomArchetype(list) {
    if (!list.length) return 'Fighter';
    const idx = Math.floor(secureRandom() * list.length);
    return list[idx] || list[0];
}

/**
 * @param {HTMLElement|null} rootEl
 * @param {string} text
 */
function setQuickStartStatus(rootEl, text) {
    const status = rootEl?.querySelector('#rt-quickstart-status');
    if (status) status.textContent = text;
}

/**
 * @param {HTMLElement|null} rootEl
 * @param {boolean} disabled
 */
function setQuickStartBusy(rootEl, disabled) {
    if (!rootEl) return;
    const hasSelectedGenre = Boolean(rootEl.querySelector('.rt-quickstart-genre-btn.is-selected'));
    const hasOnboardingName = Boolean(/** @type {HTMLInputElement|null} */ (rootEl.querySelector('#rt-onboarding-rolled-name'))?.value?.trim());
    rootEl.querySelectorAll('.rt-quickstart button, .rt-random-char-btn').forEach((btn) => {
        const btnEl = /** @type {HTMLButtonElement} */ (btn);
        btnEl.classList.toggle('is-busy', disabled);
        if (disabled) {
            btnEl.disabled = true;
        } else if (btnEl.id === 'rt-quickstart-roll-name' || btnEl.id === 'rt-quickstart-begin') {
            btnEl.disabled = !hasSelectedGenre;
        } else if (btnEl.dataset.nameRequired === 'true') {
            btnEl.disabled = !hasOnboardingName;
        } else {
            btnEl.disabled = false;
        }
    });
    rootEl.querySelectorAll('.rt-quickstart input, .rt-quickstart textarea').forEach((field) => {
        /** @type {HTMLInputElement|HTMLTextAreaElement} */ (field).disabled = disabled;
    });
    const genBtn = /** @type {HTMLButtonElement|null} */ (rootEl.querySelector('#rt-cr-generate-btn'));
    if (genBtn) genBtn.disabled = disabled;
}

/**
 * Apply the player's current Narrator Configuration before Instant Action begins.
 */
async function applyQuickStartConfiguration() {
    await refreshManagedMain();

    refreshPromptConfigurationViews(document);
}

/**
 * Send an outgoing user chat message the same way CYOA buttons do.
 * @param {string} text
 */
async function sendOutgoingChatMessage(text) {
    await submitUserMessage(text, { source: 'multihog:quick-start' });
}

/**
 * Full Instant Action pipeline for one genre. Steps are strictly sequential.
 * @param {string} genre
 * @param {HTMLElement|null} [rootEl]
 * @param {string} [selectedName]
 * @param {string} [instructionText]
 */
export async function runQuickStart(genre, rootEl = null, selectedName = '', instructionText = '') {
    if (_quickStartRunning) {
        toastr['info']('Quick Start is already running. Please wait.', 'Quick Start');
        return;
    }

    const validGenre = ['fantasy', 'realistic', 'scifi', 'horror'].includes(genre) ? genre : 'fantasy';
    const root = rootEl || /** @type {HTMLElement|null} */ (document.querySelector('.rt-empty'));
    const nameVal = String(selectedName || '').trim();
    const instantActionInstructions = normalizeInstantActionInstructions(instructionText);

    _quickStartRunning = true;
    setQuickStartBusy(root, true);

    const [portraits, view] = await Promise.all([
        import('./portraits.js').catch(() => null),
        import('../../multihog/tracker-view.js').catch(() => null),
    ]);
    portraits?.beginAutoGenerationHold?.();
    try {
        const session = captureCharacterSetupSession();
        await flushStateSaves(); session.assertCurrent();
        setQuickStartStatus(root, 'Enabling systems…');
        await applyQuickStartConfiguration();
        session.assertCurrent();

        await saveCharacterCreatorValues(root || {}, { onboardingGenre: validGenre });
        session.assertCurrent();
        const s = readCreatorPreferences(['onboardingLevel', 'onboardingInstantActionRandomLevel', 'onboardingGearTier',
            'onboardingPersonaWords', 'onboardingPersonaWordsCustom', 'onboardingSendStarterMessage']);

        const archetypes = getArchetypesForGenre(validGenre);
        const className = pickRandomArchetype(archetypes);
        const noLevel = s.onboardingLevel === 'none';
        const randomLevel = s.onboardingInstantActionRandomLevel === true;
        const level = resolveInstantActionStartingLevel({
            noLevel,
            randomLevel,
            random: secureRandom,
        });
        const gearTier = s.onboardingGearTier || 'auto';
        const wordCount = resolveInstantActionPlayerCardWords(
            s.onboardingPersonaWords || '150',
            s.onboardingPersonaWordsCustom,
        );
        const genreLabel = GENRE_LABELS[validGenre] || validGenre;
        const setupLevel = extractInstantActionLevel(instantActionInstructions);
        const levelDetail = setupLevel != null
            ? `Lv ${setupLevel} (Initial Setup)`
            : (noLevel ? 'no levels' : `Lv ${level}`);
        const creationDetails = [
            genreLabel,
            instantActionInstructions ? 'custom setup' : className,
            nameVal || 'AI-chosen name',
            levelDetail,
        ].join(' · ');

        setQuickStartStatus(root, `Creating character (${creationDetails})…`);
        const { charName } = await generateQuickStartCharacter({
            genre: validGenre,
            className,
            level,
            gearTier,
            nameVal,
            instantActionInstructions,
        });
        session.assertCurrent();

        setQuickStartStatus(root, 'Creating Lorebook Agent Player Card…');
        const bio = await generatePersonaBio(
            charName,
            wordCount,
            buildInstantActionPromptSection(instantActionInstructions),
        );
        session.assertCurrent();
        if (!bio) {
            throw new Error('Persona generation returned empty.');
        }
        const ok = await addPlayerCardToLorebookAgent(charName, bio, wordCount);
        session.assertCurrent();
        if (!ok) {
            throw new Error('Could not add Player Card — no active chat.');
        }

        setQuickStartStatus(root, 'Creating name-only chat persona…');
        await activateSillyTavernPersona(charName, { session });
        session.assertCurrent();

        const readyDetail = instantActionInstructions ? 'custom instructions' : className;
        if (s.onboardingSendStarterMessage !== false) {
            setQuickStartStatus(root, 'Starting adventure…');
            await sendOutgoingChatMessage(buildInstantActionOpeningMessage(instantActionInstructions));
            session.assertCurrent();
            setQuickStartStatus(root, `Ready — ${charName} (${readyDetail})`);
        } else {
            setQuickStartStatus(root, `Ready — ${charName} (${readyDetail}). Type your first action.`);
        }
        toastr['success'](`Quick Start ready: ${charName} · ${readyDetail}`, 'Quick Start');
    } catch (err) {
        const msg = err?.message || String(err);
        console.error('[Quick Start]', err);
        setQuickStartStatus(root, 'Ready');
        toastr['error'](`Quick Start failed: ${msg}`, 'Quick Start', { timeOut: 8000 });
    } finally {
        portraits?.endAutoGenerationHold?.(view?.refreshAll || null);
        _quickStartRunning = false;
        setQuickStartBusy(root, false);
    }
}

/**
 * Wire Quick Start genre buttons inside an onboarding root.
 * @param {HTMLElement} rootEl
 */
export function bindQuickStartEvents(rootEl) {
    if (!rootEl) return;
    const section = rootEl.querySelector('#rt-quickstart');
    if (!section || /** @type {any} */ (section)._qsBound) return;
    /** @type {any} */ (section)._qsBound = true;

    const genreButtons = [...section.querySelectorAll('.rt-quickstart-genre-btn')];
    const rollButton = /** @type {HTMLButtonElement|null} */ (section.querySelector('#rt-quickstart-roll-name'));
    const startButton = /** @type {HTMLButtonElement|null} */ (section.querySelector('#rt-quickstart-begin'));
    const nameInput = /** @type {HTMLInputElement|null} */ (section.querySelector('#rt-quickstart-name'));
    const instructionsInput = /** @type {HTMLTextAreaElement|null} */ (section.querySelector('#rt-quickstart-instructions'));
    const wordCountSelect = /** @type {HTMLSelectElement|null} */ (section.querySelector('#rt-quickstart-persona-words'));
    const wordCountCustom = /** @type {HTMLInputElement|null} */ (section.querySelector('#rt-quickstart-persona-words-custom'));
    const sendStarterCheckbox = /** @type {HTMLInputElement|null} */ (section.querySelector('#rt-quickstart-send-starter'));
    const randomLevelCheckbox = /** @type {HTMLInputElement|null} */ (section.querySelector('#rt-quickstart-random-level'));
    let selectedGenre = '';
    let selectedName = '';

    const persistQuickStartOptions = async () => {
        const values = {};
        if (wordCountSelect) values.onboardingPersonaWords = wordCountSelect.value || '150';
        if (wordCountCustom) values.onboardingPersonaWordsCustom = wordCountCustom.value;
        if (wordCountCustom) wordCountCustom.style.display = wordCountSelect?.value === 'other' ? 'block' : 'none';
        if (sendStarterCheckbox) values.onboardingSendStarterMessage = !!sendStarterCheckbox.checked;
        if (randomLevelCheckbox) values.onboardingInstantActionRandomLevel = !!randomLevelCheckbox.checked;
        if (Object.keys(values).length) await saveCharacterCreatorValues(rootEl, values);
    };
    const reportSaveFailure = error => { if (rootEl.isConnected) toastr.error(error.message, 'Quick Start settings were not saved'); };

    genreButtons.forEach((btn) => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            selectedGenre = /** @type {HTMLButtonElement} */ (btn).dataset.genre || 'fantasy';
            genreButtons.forEach((genreButton) => {
                const isSelected = genreButton === btn;
                genreButton.classList.toggle('is-selected', isSelected);
                genreButton.setAttribute('aria-pressed', String(isSelected));
            });
            if (rollButton) rollButton.disabled = false;
            if (startButton) startButton.disabled = false;
            setQuickStartStatus(rootEl, `${GENRE_LABELS[selectedGenre] || selectedGenre} selected — name optional`);
        });
    });

    rollButton?.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!selectedGenre) return;
        selectedName = pickGenreCharacterName(selectedGenre);
        if (nameInput) nameInput.value = selectedName;
        if (startButton) startButton.disabled = false;
        setQuickStartStatus(rootEl, 'Name ready — reroll or begin');
    });

    nameInput?.addEventListener('input', () => {
        selectedName = nameInput.value.trim();
        if (selectedName) {
            setQuickStartStatus(rootEl, 'Name ready — edit, reroll, or begin');
        } else if (selectedGenre) {
            setQuickStartStatus(rootEl, 'Name blank — the AI will choose');
        }
    });

    wordCountSelect?.addEventListener('change', () => void persistQuickStartOptions().catch(reportSaveFailure));
    wordCountCustom?.addEventListener('change', () => void persistQuickStartOptions().catch(reportSaveFailure));
    sendStarterCheckbox?.addEventListener('change', () => void persistQuickStartOptions().catch(reportSaveFailure));
    randomLevelCheckbox?.addEventListener('change', () => void persistQuickStartOptions().catch(reportSaveFailure));

    startButton?.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!selectedGenre) return;
        try {
            const session = captureCharacterSetupSession();
            await persistQuickStartOptions(); session.assertCurrent();
            void runQuickStart(selectedGenre, rootEl, selectedName, instructionsInput?.value || '');
        } catch (error) { reportSaveFailure(error); }
    });
}
