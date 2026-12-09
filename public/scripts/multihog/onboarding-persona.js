import { readCreatorPreferences, readCharacterCreationMemo } from './character-creator-state.js';
import { saveCharacterCreatorValues } from './character-creator-editor.js';
import { captureCharacterSetupSession, runCharacterSetupInstruction } from './character-setup-client.js';
import { flushStateSaves } from '../extensions/multihog/src/state/sqlite-state-store.js';

const fields = ['onboardingCreatePersona', 'onboardingCreateSillyTavernPersona', 'onboardingPersonaWords', 'onboardingPersonaWordsCustom'];
export function createOnboardingPersonaActions({ read = readCreatorPreferences, memo = readCharacterCreationMemo, save = saveCharacterCreatorValues,
    nameFromMemo, activate, biography, show,
    tracker = runCharacterSetupInstruction, flush = flushStateSaves } = {}) {
    if ([nameFromMemo, activate, biography, show].some(service => typeof service !== 'function')) throw new TypeError('Explicit onboarding persona services are required.');
    const controller = {
        async savePreferences(root) {
            const values = {};
            for (const [selector, key, checkbox] of [['#rt-onboarding-player-card-cb', fields[0], true], ['#rt-onboarding-st-persona-cb', fields[1], true],
                ['#rt-onboarding-persona-words', fields[2]], ['#rt-onboarding-persona-words-custom', fields[3]]]) {
                const node = root.querySelector(selector);
                if (node) values[key] = checkbox ? Boolean(node.checked) : node.value || (key === fields[2] ? '150' : '');
            }
            if (Object.keys(values).length) await save(root, values);
        },
        async finish(hints = '', { session, preferredName = '', preserveActivePersona = false }, preferences) {
            session.assertCurrent();
            preferences ??= read(fields);
            if (!preferences.onboardingCreatePersona && preferences.onboardingCreateSillyTavernPersona === false) return;
            const name = String(preferredName || '').trim() || nameFromMemo(memo(session.chatId)) || 'My Character';
            if (preferences.onboardingCreateSillyTavernPersona !== false) {
                await activate(name, { preserveExistingDescription: preserveActivePersona, session });
                session.assertCurrent();
            }
            if (!preferences.onboardingCreatePersona) return;
            const words = preferences.onboardingPersonaWords === 'other' ? preferences.onboardingPersonaWordsCustom : preferences.onboardingPersonaWords;
            const count = Math.max(50, Math.min(5000, parseInt(String(words || '150'), 10) || 150));
            const bio = await biography(name, count, hints);
            session.assertCurrent();
            if (!bio) throw new Error('Character created, but Player Card generation failed.');
            show(bio, name, count, hints);
        },
    };
    return { ...controller, async run(root, instruction, hints, { session, connectionSettings, ...options }) {
        session.assertCurrent();
        await flush(); session.assertCurrent();
        await controller.savePreferences(root); session.assertCurrent();
        const preferences = structuredClone(read(fields));
        await tracker(instruction, { session, connectionSettings, systemPromptMode: 'modules_only' });
        session.assertCurrent();
        await controller.finish(hints, { ...options, session }, preferences);
    } };
}
export async function runOnboardingCharacter(root, instruction, hints, options) {
    options.session.assertCurrent();
    const [feature, portraits, view] = await Promise.all([
        import('../extensions/multihog/character-creator.js'),
        import('../extensions/multihog/portraits.js').catch(() => null),
        import('./tracker-view.js').catch(() => null),
    ]);
    const actions = createOnboardingPersonaActions({ nameFromMemo: feature.extractCharNameFromMemo,
        activate: feature.activateSillyTavernPersona, biography: feature.generatePersonaBio, show: feature.showPersonaConfirmOverlay });
    portraits?.beginAutoGenerationHold?.();
    try {
        return await actions.run(root, instruction, hints, options);
    } finally {
        portraits?.endAutoGenerationHold?.(view?.refreshAll || null);
    }
}

export function createTrackerCardAction({ capture = captureCharacterSetupSession, read = readCreatorPreferences, memo = readCharacterCreationMemo,
    load = () => import('../extensions/multihog/character-creator.js') } = {}) {
    return async () => {
        const session = capture(); session.assertCurrent();
        const preferences = read(['onboardingPersonaWords', 'onboardingPersonaWordsCustom']), text = memo(session.chatId);
        if (!/\[CHARACTER\]/i.test(text)) throw new Error('No [CHARACTER] block found in the state memo.');
        const feature = await load(); session.assertCurrent();
        const name = feature.extractCharNameFromMemo(text) || 'My Character';
        const words = preferences.onboardingPersonaWords === 'other' ? preferences.onboardingPersonaWordsCustom : preferences.onboardingPersonaWords;
        const count = Math.max(50, Math.min(5000, parseInt(String(words || '150'), 10) || 150));
        const options = { chatLookback: 3, preferCharacterBlock: true };
        const hints = '\n\nSource: existing [CHARACTER] sheet. Match its stats, class, gear, and traits. Use the last 3 story messages only for voice, relationships, and current situation.';
        const bio = await feature.generatePersonaBio(name, count, hints, options); session.assertCurrent();
        if (!bio) throw new Error('Player Card generation failed.');
        feature.showPersonaConfirmOverlay(bio, name, count, hints, options);
    };
}
export const createPlayerCardFromTracker = () => createTrackerCardAction()();
