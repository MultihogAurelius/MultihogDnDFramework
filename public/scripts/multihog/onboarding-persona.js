import { readCreatorPreferences, readCharacterCreationMemo } from './character-creator-state.js';
import { saveCharacterCreatorValues } from './character-creator-editor.js';
import { runCharacterSetupInstruction } from './character-setup-client.js';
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
    const feature = await import('../extensions/multihog/character-creator.js');
    const actions = createOnboardingPersonaActions({ nameFromMemo: feature.extractCharNameFromMemo,
        activate: feature.activateSillyTavernPersona, biography: feature.generatePersonaBio, show: feature.showPersonaConfirmOverlay });
    return actions.run(root, instruction, hints, options);
}
