import { readStateComponent, commitGlobalValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { applyChatSetup } from '../extensions/multihog/src/state/chat-setup.js';
import { captureUtilityEditorContext, assertUtilityEditorContext } from './utility-editor-context.js';
import { createOwnedPreferenceEditor } from './owned-preference-editor.js';
import { buildWizardSystemPrompt } from './game-system-contract.js';

export const WIZARD_CONTEXT_FIELDS = Object.freeze(['gameSystemWizardLookback', 'gameSystemWizardLookbackAll',
    'gameSystemWizardInjectLore', 'gameSystemWizardInjectMemo', 'gameSystemWizardInjectModulePrompts', 'gameSystemWizardModuleExampleKeys']);
const preferenceFields = [...WIZARD_CONTEXT_FIELDS, 'gameSystemWizardSystemPrompt'];
const catalogFields = ['customFields', 'customSyspromptLibrary', 'gameSystems', 'trackerModuleDatabase', 'syspromptSnippetDatabase', 'gameSystemDatabase'];
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Resolve only the catalogs displayed here, never memo/maps or a mutable global facade. */
export function readGameSystemCatalog({ read = readStateComponent, capture = captureUtilityEditorContext } = {}) {
    const context = capture({ globalFields: [], read });
    const settings = structuredClone(read('global-config', { fields: catalogFields }).value);
    if (context.chat) {
        const campaign = read('campaign-config', { chatId: context.chat.chatId, fields: ['setup', 'modules', 'syspromptModules'] });
        if (campaign.scopeId !== context.chat.chatId) throw new Error('The Wizard campaign changed.');
        Object.assign(settings, campaign.value);
        applyChatSetup(settings, settings.setup);
    }
    return settings;
}

function valid(key, value) {
    if (key === 'gameSystemWizardLookback') return Number.isInteger(value) && value >= 0 && value <= 200;
    if (key === 'gameSystemWizardModuleExampleKeys') return Array.isArray(value) && value.length <= 1000
        && new Set(value).size === value.length && value.every(key => typeof key === 'string' && key.length <= 200);
    if (key === 'gameSystemWizardSystemPrompt') return typeof value === 'string' && value.length <= 64000;
    return WIZARD_CONTEXT_FIELDS.includes(key) && typeof value === 'boolean';
}

export function createWizardPreferences({ context, read = readStateComponent, write = commitGlobalValues,
    capture = captureUtilityEditorContext, assert = assertUtilityEditorContext, create = createOwnedPreferenceEditor,
    onError = () => {}, ...queueOptions } = {}) {
    context ||= capture({ globalFields: [], read });
    const assertContext = candidate => assert(candidate || context, { read });
    assertContext();
    const settings = { ...readGameSystemCatalog({ read, capture: () => context }),
        ...structuredClone(read('global-config', { fields: preferenceFields }).value) };
    const queue = create('global-config', { label: 'Wizard preferences', fields: { 'global-config': preferenceFields }, valid, matches: equal }, {
        ...queueOptions, onError,
        read: (...args) => { assertContext(); return read(...args); },
        global: async (values, options) => {
            assertContext();
            const result = await write(values, options);
            if (result?.scopeId !== 'current' || result.component !== 'global-config' || !Number.isSafeInteger(result.revision)
                || result.revision < options.expectedRevision || result.revision > options.expectedRevision + 1
                || Object.entries(values).some(([key, value]) => !equal(result.value?.[key], value))) {
                throw new Error('Invalid Wizard preference acknowledgement. Reload before editing.');
            }
            assertContext({ ...context, globalView: result });
            context.globalView = { ...context.globalView, revision: result.revision };
            return result;
        },
    });
    function stage(values, delay = 600) {
        const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) => !equal(settings[key], value)));
        if (!Object.keys(changed).length) return;
        queue.stage(changed, delay);
        Object.assign(settings, structuredClone(changed));
    }
    return { settings, context, assertCurrent: () => { if (!queue.isCurrent()) throw new Error('The Wizard chat changed.'); assertContext(); },
        stageContext(prefs, delay = 600) {
            stage({ gameSystemWizardLookback: prefs.lookback, gameSystemWizardLookbackAll: prefs.lookbackAll,
                gameSystemWizardInjectLore: prefs.injectLore, gameSystemWizardInjectMemo: prefs.injectMemo,
                gameSystemWizardInjectModulePrompts: prefs.injectModulePrompts, gameSystemWizardModuleExampleKeys: prefs.moduleExampleKeys }, delay);
        },
        stagePrompt(text, delay = 600) {
            const trimmed = String(text || '').trim();
            stage({ gameSystemWizardSystemPrompt: trimmed === buildWizardSystemPrompt() ? '' : trimmed }, delay);
        },
        async flush() { await queue.flush(); if (!queue.isCurrent()) throw new Error('The Wizard chat changed.'); assertContext(); },
    };
}
