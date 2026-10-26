import { MULTIHOG_RELEASE } from '../../public/scripts/multihog/release.js';
import { computeBundledPromptsFingerprint, computeBundledPromptCategoryFingerprints, PROMPT_DEFAULTS_CATEGORIES } from '../../public/scripts/extensions/multihog/src/state/factory-and-diff.js';
import { buildDefaultSettings } from '../../public/scripts/extensions/multihog/src/state/defaults.js';
import { DEFAULT_MODULES } from '../../public/scripts/extensions/multihog/src/state/default-modules.js';
import { buildNpcInstruction } from '../../public/scripts/extensions/multihog/src/state/module-instructions.js';
import { lorebookPromptTemplateKeys } from '../../public/scripts/extensions/multihog/src/state/lorebook-prompt-templates.js';
import { refreshCyoaConfigToShipped } from '../../public/scripts/extensions/multihog/constants.js';
import { stateAuthorityForKey } from '../../public/scripts/multihog/schema-registry.js';
import { CYOA_VISUAL_CONFIG_KEYS } from '../../public/scripts/extensions/multihog/src/state/chat-setup.js';
import { MultihogStateError } from './errors.js';

const fail = (message, code = 'INVALID_PROMPT_RELEASE_INTENT', status = 400) => { throw new MultihogStateError(message, code, status); };
export const PROMPT_RELEASE_COMPONENTS = ['global-config', 'campaign-config', 'scheduler', 'tracker'];
const categories = {
    sysprompt: ['customSysprompt', 'cyoaConfig'],
    tracker: ['systemPromptTemplate', 'userPromptSuffix', 'stockPrompts'],
    lorebook: [...lorebookPromptTemplateKeys(), 'routerModules'],
    world: ['mapArchitectSystemPrompt', 'mapUpdaterSystemPrompt', 'mapEvolutionSystemPrompt', 'mapEvolutionCompressSystemPrompt',
        'worldProgressionSystemPrompt', 'worldProgressionSkeletonSystemPrompt'],
    sections: ['npcCoreSections', 'pcCoreSections', 'routerModules'],
};
export const PROMPT_RESET_PRESETS = Object.freeze({
    core: ['systemPromptTemplate', 'userPromptSuffix'],
    stock: ['stockPrompts', 'blockOrder', 'modules'],
    agent: lorebookPromptTemplateKeys('agent'),
    all: ['systemPromptTemplate', 'userPromptSuffix', 'stockPrompts', 'blockOrder', 'modules',
        ...lorebookPromptTemplateKeys(), 'worldProgressionSystemPrompt', 'worldProgressionSkeletonSystemPrompt'],
});
export function validatePromptReset(input) {
    if (!input || !Object.hasOwn(PROMPT_RESET_PRESETS, input.preset)) fail('Choose a known prompt reset preset.');
    const { preset, ...captured } = input;
    validatePromptRelease({ ...captured, categories: [] });
    if (Object.hasOwn(captured, 'categories') || Object.hasOwn(captured, 'autoUpdate')) fail('A manual reset cannot change release acknowledgement or update policy.');
    if (!captured.chatId && preset !== 'agent') fail('Load a campaign before resetting its prompts.', 'CAMPAIGN_REQUIRED', 409);
}
export function promptReleaseManifest() {
    return { version: MULTIHOG_RELEASE, fingerprint: computeBundledPromptsFingerprint(), categoryFingerprints: computeBundledPromptCategoryFingerprints() };
}
export function inspectPromptRelease(repository, { chatId = '' } = {}) {
    if (typeof chatId !== 'string') fail('A chat UUID or an empty global-only context is required.');
    const db = repository.database, own = !db.isTransaction;
    if (own) db.exec('BEGIN');
    try {
        const global = repository.getStoredComponent('global', 'current', 'global-config');
        const chat = chatId ? db.prepare('SELECT revision FROM chats WHERE id=? AND deleted_at IS NULL').get(chatId) : null;
        if (chatId && !chat) fail('The reviewed campaign no longer exists.', 'CHAT_NOT_FOUND', 404);
        const release = promptReleaseManifest(), prior = global.value.promptDefaultsRelease;
        const result = { chatId, chatRevision: chat ? Number(chat.revision) : null, release,
            expectedRevisions: { 'global-config': global.revision },
            acknowledgedFingerprint: global.value.lastSeenPromptDefaultsFingerprint || '',
            acknowledgedVersion: global.value.lastResetVersion || '', autoUpdate: Boolean(global.value.autoResetPromptsOnUpdate),
            changedCategories: PROMPT_DEFAULTS_CATEGORIES.filter(category => prior?.categoryFingerprints?.[category] !== release.categoryFingerprints[category]) };
        if (chatId) for (const component of PROMPT_RELEASE_COMPONENTS.slice(1)) result.expectedRevisions[component] = repository.getStoredComponent('campaign', chatId, component).revision;
        if (own) db.exec('COMMIT'); return result;
    } catch (error) { if (own) db.exec('ROLLBACK'); throw error; }
}
export function validatePromptRelease(input) {
    const keys = ['chatId', 'expectedChatRevision', 'expectedRevisions', 'fingerprint', 'mutationId', 'categories', 'autoUpdate'];
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key))) fail('Only a captured prompt-release intent is accepted.');
    const components = input.chatId ? PROMPT_RELEASE_COMPONENTS : ['global-config'];
    if (typeof input.chatId !== 'string' || typeof input.mutationId !== 'string' || !input.mutationId || input.mutationId.length > 128
        || !input.expectedRevisions || Object.keys(input.expectedRevisions).some(key => !components.includes(key))
        || components.some(key => !Number.isSafeInteger(input.expectedRevisions[key]) || input.expectedRevisions[key] < 0)
        || (input.chatId && (!Number.isSafeInteger(input.expectedChatRevision) || input.expectedChatRevision < 0))) fail('Reviewed revisions and a mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
    if (!Array.isArray(input.categories) || new Set(input.categories).size !== input.categories.length
        || input.categories.some(category => !PROMPT_DEFAULTS_CATEGORIES.includes(category))
        || (input.autoUpdate !== undefined && typeof input.autoUpdate !== 'boolean') || typeof input.fingerprint !== 'string') fail('Select known categories and an explicit automatic-update policy.');
    if (!input.chatId && input.categories.some(category => ['sysprompt', 'tracker'].includes(category))) fail('Load a campaign before resetting campaign prompts.', 'CAMPAIGN_REQUIRED', 409);
}
/** Only selected prompt leaves and compact release metadata are changed. */
export function preparePromptRelease(repository, input, { resetPreset = null } = {}) {
    const inspection = inspectPromptRelease(repository, { chatId: input.chatId });
    if (inspection.release.fingerprint !== input.fingerprint || inspection.chatRevision !== (input.expectedChatRevision ?? null)
        || Object.entries(inspection.expectedRevisions).some(([key, value]) => input.expectedRevisions[key] !== value)) fail('The reviewed release or configuration changed. Reopen the prompt update.', 'REVISION_CONFLICT', 409);
    const global = repository.getStoredComponent('global', 'current', 'global-config');
    const campaign = input.chatId ? repository.getStoredComponent('campaign', input.chatId, 'campaign-config') : { value: {}, revision: 0 };
    const scheduler = input.chatId ? repository.getStoredComponent('campaign', input.chatId, 'scheduler') : { value: {} };
    const tracker = input.chatId ? repository.getStoredComponent('campaign', input.chatId, 'tracker') : { value: {} };
    const factory = buildDefaultSettings(), settings = {};
    const fields = new Set(resetPreset ? PROMPT_RESET_PRESETS[resetPreset] : input.categories.flatMap(category => categories[category]));
    // Resolve only owning prompt leaves and NPC formatting dependencies, never
    // clone cartridges, libraries, portraits, memo bodies or unrelated settings.
    const inputs = new Set([...fields, 'npcMajorWords', 'npcMinorWords', 'npcCoreSections', 'npcRelationshipBars',
        'npcRelationshipMaxDefault', 'npcRelationshipMax', 'use24hTime', 'useDdMmYyFormat']);
    for (const key of inputs) {
        const documents = [tracker.value, scheduler.value, campaign.value, global.value];
        const source = documents.find(value => Object.hasOwn(value, key));
        settings[key] = structuredClone(source ? source[key] : factory[key]);
    }
    if (fields.has('routerModules')) {
        settings.routerModules = { ...structuredClone(factory.routerModules), ...settings.routerModules };
        for (const [id, module] of Object.entries(settings.routerModules)) settings.routerModules[id] = { ...factory.routerModules[id], ...module };
    }
    if (fields.has('cyoaConfig')) settings.cyoaConfig = { ...structuredClone(factory.cyoaConfig), ...settings.cyoaConfig };
    for (const key of fields) if (key !== 'routerModules' && key !== 'cyoaConfig') settings[key] = structuredClone(factory[key]);
    if (input.categories.includes('sysprompt')) {
        settings.cyoaConfig = refreshCyoaConfigToShipped(structuredClone(settings.cyoaConfig), { resetSlots: true });
        for (const key of CYOA_VISUAL_CONFIG_KEYS) { delete settings.cyoaConfig[key]; delete factory.cyoaConfig[key]; }
    }
    if (input.categories.includes('lorebook')) {
        for (const [id, def] of Object.entries(DEFAULT_MODULES)) if (settings.routerModules?.[id]) {
            settings.routerModules[id].instruction = id === 'npc' ? buildNpcInstruction(settings.npcMajorWords, settings.npcMinorWords, false, settings) : def.instruction;
            settings.routerModules[id].format = def.format;
        }
    } else if (input.categories.includes('sections') && settings.routerModules?.npc) settings.routerModules.npc.instruction = buildNpcInstruction(settings.npcMajorWords, settings.npcMinorWords, false, settings);
    if (!resetPreset) {
        Object.assign(settings, { lastResetVersion: inspection.release.version, lastSeenPromptDefaultsFingerprint: inspection.release.fingerprint,
            promptDefaultsRelease: inspection.release });
        for (const key of ['lastResetVersion', 'lastSeenPromptDefaultsFingerprint', 'promptDefaultsRelease']) fields.add(key);
    }
    if (input.autoUpdate !== undefined) { fields.add('autoResetPromptsOnUpdate'); settings.autoResetPromptsOnUpdate = input.autoUpdate; }
    const writes = [];
    for (const [component, stored] of [['global-config', global], ['campaign-config', campaign]]) {
        const operations = [...fields].filter(key => stateAuthorityForKey(key) === component).flatMap(path => {
            const value = settings[path], sparse = JSON.stringify(value) === JSON.stringify(factory[path]) ? undefined : value;
            return JSON.stringify(stored.value[path]) === JSON.stringify(sparse) ? [] : [sparse === undefined ? { type: 'delete', path } : { type: 'set', path, value: sparse }];
        });
        if (operations.length) writes.push({ scope: component === 'global-config' ? 'global' : 'campaign', scopeId: component === 'global-config' ? 'current' : input.chatId,
            component, expectedRevision: stored.revision, operations });
    }
    return { writes, release: inspection.release };
}
