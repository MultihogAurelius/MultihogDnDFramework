import { getChatIdentity } from '../chat-state-client.js';
import { readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { resolveBarBackground } from '../extensions/multihog/src/features/bar-colors.js';

export const RENDERER_GLOBAL_FIELDS = Object.freeze([
    'animateAllCustomBarChanges', 'animateHpBarChanges', 'customFields', 'inventoryWorthMode', 'showTotalInventoryValue',
    'fullViewSections', 'categoryRenderOptions', 'xpBarAtBottom',
    'displayGroups', 'displayGroupsEnabled', 'displayGroupsShowGaps',
]);
export const RENDERER_CAMPAIGN_FIELDS = Object.freeze(['modules', 'modulePageSizes', 'blockOrder', 'syspromptModules']);
export const ONBOARDING_GLOBAL_FIELDS = Object.freeze([
    'onboardingGenre', 'onboardingGearTier', 'onboardingLevel', 'onboardingPersonaWords', 'onboardingPersonaWordsCustom',
    'onboardingInstantActionRandomLevel', 'onboardingSendStarterMessage', 'onboardingUseCombatScalingGuide',
    'onboardingCustomInstructions', 'onboardingCreatePersona',
]);
export const ONBOARDING_SCHEDULER_FIELDS = Object.freeze(['useDdMmYyFormat', 'use24hTime', 'initialDate', 'initialTime']);
export const RENDERER_VISUAL_FIELDS = Object.freeze(['customPortraits', 'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId']);

/** Small acknowledged rendering slices; no mutable editor state or unrelated campaign payloads. */
export function createRendererStateReader({ read = readStateComponent, identity = getChatIdentity } = {}) {
    function campaign(component, fields) {
        const target = identity();
        const chatId = target.state === 'loaded' ? target.chatId : null;
        if (!chatId) return {};
        const snapshot = read(component, { chatId, fields });
        if (chatId && snapshot.scopeId !== chatId) {
            throw Object.assign(new Error('The renderer campaign is not loaded.'), { code: 'CAMPAIGN_NOT_LOADED' });
        }
        return snapshot.value;
    }
    return {
        configuration: (fields = [...RENDERER_GLOBAL_FIELDS, ...RENDERER_CAMPAIGN_FIELDS]) => {
            if (!Array.isArray(fields) || fields.some(field => !RENDERER_GLOBAL_FIELDS.includes(field) && !RENDERER_CAMPAIGN_FIELDS.includes(field))) {
                throw new TypeError('Unknown renderer configuration field.');
            }
            const global = [...new Set(fields.filter(field => RENDERER_GLOBAL_FIELDS.includes(field)))];
            const local = [...new Set(fields.filter(field => RENDERER_CAMPAIGN_FIELDS.includes(field)))];
            return Object.freeze({ ...(global.length ? read('global-config', { fields: global }).value : {}),
                ...(local.length ? campaign('campaign-config', local) : {}) });
        },
        onboarding: () => Object.freeze({ ...read('global-config', { fields: ONBOARDING_GLOBAL_FIELDS }).value,
            ...campaign('scheduler', ONBOARDING_SCHEDULER_FIELDS) }),
        visual: () => Object.freeze({ ...read('global-config', { fields: ['enablePortraits'] }).value,
            ...campaign('tracker', ['memoActorBindings']), ...campaign('visual', RENDERER_VISUAL_FIELDS) }),
        barBackground: (id, fallback, percentage = null) => id
            ? resolveBarBackground(read('global-config', { fields: ['barColors'] }).value.barColors?.[id], fallback, percentage, id) : fallback,
        barPercentage: id => Boolean(id && read('global-config', { fields: ['barColors'] }).value.barColors?.[id]?.showAsPercentage),
        barAnimation: (id, fallback = false) => Boolean(id && (read('global-config', { fields: ['barColors'] }).value.barColors?.[id]?.animateChanges ?? fallback)),
    };
}
const reader = createRendererStateReader();
export const readRendererConfiguration = fields => reader.configuration(fields);
export const readOnboardingConfiguration = () => reader.onboarding();
export const readRendererVisual = () => reader.visual();
export const getBarBackground = (...args) => reader.barBackground(...args);
export const getBarShowAsPercentage = id => reader.barPercentage(id);
export const getBarAnimateChanges = (...args) => reader.barAnimation(...args);
