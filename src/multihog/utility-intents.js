import { MultihogStateError } from './errors.js';
import { buildThemeGenerationPayload, validateThemeIntent } from './theme-generation.js';
import { buildCustomFieldGenerationPayload, validateCustomFieldIntent } from './custom-field-generation.js';
import { buildModuleEditPayload, validateModuleEditIntent } from './module-generation.js';
import { buildBiographyPayload, validateBiographyIntent } from './biography-generation.js';
import { buildNpcEditPayload, validateNpcEditIntent } from './npc-edit-generation.js';
import { buildNpcGenerationPayload, validateNpcGenerationIntent } from './npc-generation.js';
import { buildPortraitPayload, validatePortraitIntent } from './portrait-generation.js';
import { buildGameSystemPayload, validateGameSystemIntent } from './game-system-generation.js';
import { buildCompanionPayload, validateCompanionIntent } from './companion-context.js';

const definitions = {
    'companion-turn': { purpose: 'Adventure Companion', scopes: ['global', 'campaign'], kind: 'companion-turn', tracker: 'campaign', companion: 'campaign',
        error: 'INVALID_COMPANION_INTENT', validate: validateCompanionIntent, build: buildCompanionPayload },
    'game-system-preview': { purpose: 'Game Systems Wizard', scopes: ['global', 'campaign'], kind: 'game-system', tracker: 'campaign',
        error: 'INVALID_GAME_SYSTEM_INTENT', validate: validateGameSystemIntent, build: buildGameSystemPayload },
    'portrait-subject': { purpose: 'Visual Prompt', scopes: ['campaign'], kind: 'visual-prompt', tracker: true, visual: true,
        error: 'INVALID_PORTRAIT_INTENT', validate: validatePortraitIntent, build: buildPortraitPayload },
    ...Object.fromEntries(['minimal-review', 'adapt', 'freeform', 'archetype'].map(mode => [`panel-npc-${mode}`, {
        purpose: 'NPC Creator', scopes: ['campaign'], kind: `npc-${mode}`, tracker: true,
        error: 'INVALID_NPC_GENERATION_INTENT', validate: validateNpcGenerationIntent, build: buildNpcGenerationPayload,
    }])),
    'panel-npc-ai-edit': { purpose: 'NPC Entry Editor', scopes: ['campaign'], kind: 'npc-entry-edit', error: 'INVALID_NPC_EDIT_INTENT', validate: validateNpcEditIntent, build: buildNpcEditPayload },
    'panel-pc-ai-edit': { purpose: 'Player Card Editor', scopes: ['campaign'], kind: 'player-card-edit', error: 'INVALID_BIOGRAPHY_INTENT', tracker: true, validate: validateBiographyIntent, build: buildBiographyPayload },
    'theme-wizard': { purpose: 'Theme Wizard', scopes: ['global'], kind: 'tracker-theme', error: 'INVALID_THEME_INTENT', validate: validateThemeIntent, build: buildThemeGenerationPayload },
    'custom-field-ai': { purpose: 'Custom Field Creator', scopes: ['global', 'campaign'], kind: 'custom-field', error: 'INVALID_CUSTOM_FIELD_INTENT', validate: validateCustomFieldIntent, build: buildCustomFieldGenerationPayload },
    'ui-custom-module-ai': { purpose: 'Custom Module Editor', scopes: ['global', 'campaign'], kind: 'custom-module-edit', error: 'INVALID_MODULE_EDIT_INTENT', validate: validateModuleEditIntent, build: buildModuleEditPayload },
    'ui-stock-module-ai': { purpose: 'Stock Module Editor', scopes: ['campaign'], kind: 'stock-module-edit', error: 'INVALID_MODULE_EDIT_INTENT', validate: validateModuleEditIntent, build: buildModuleEditPayload },
    'character-creator-persona-bio': { purpose: 'Character Biography', scopes: ['campaign'], kind: 'persona-biography', error: 'INVALID_BIOGRAPHY_INTENT', tracker: true, validate: validateBiographyIntent, build: buildBiographyPayload },
    'character-creator-pc-import-minimal': { purpose: 'Character Biography', scopes: ['campaign'], kind: 'pc-import-minimal', error: 'INVALID_BIOGRAPHY_INTENT', tracker: true, validate: validateBiographyIntent, build: buildBiographyPayload },
    'character-creator-pc-import-full': { purpose: 'Character Biography', scopes: ['campaign'], kind: 'pc-import-full', error: 'INVALID_BIOGRAPHY_INTENT', tracker: true, validate: validateBiographyIntent, build: buildBiographyPayload },
};

export function validateUtilityIntentRequest(request) {
    if (request.callerId === 'game-systems-wizard') throw new MultihogStateError('Browser-built Wizard prompts are no longer supported. Reload the first-party client.', 'INVALID_GAME_SYSTEM_INTENT', 400);
    if (['portrait-character', 'portrait-npc', 'portrait-location'].includes(request.callerId)) {
        throw new MultihogStateError('Browser-built portrait prompts are no longer supported. Reload the first-party client.', 'INVALID_PORTRAIT_INTENT', 400);
    }
    const registered = Object.hasOwn(definitions, request.callerId) ? definitions[request.callerId] : null;
    const spec = registered || Object.values(definitions).find(item => item.kind === request.intent?.kind);
    if (!spec && request.intent === undefined) return null;
    const fail = () => { throw new MultihogStateError('Intent jobs require matching identity, inspected revisions and server-owned prompt policy.', spec?.error || 'INVALID_UTILITY_INTENT', 400); };
    if (!spec || !request.intent || registered !== spec || request.purpose !== spec.purpose
        || !spec.scopes.includes(request.scope) || request.intent.kind !== spec.kind
        || !Number.isSafeInteger(request.expectedGlobalRevision) || request.expectedGlobalRevision < 0
        || (request.scope === 'campaign' && (!Number.isSafeInteger(request.expectedCampaignRevision) || request.expectedCampaignRevision < 0))
        || (spec?.tracker && (spec.tracker !== 'campaign' || request.scope === 'campaign') && (!Number.isSafeInteger(request.expectedTrackerRevision) || request.expectedTrackerRevision < 0))
        || (spec?.visual && (!Number.isSafeInteger(request.expectedVisualRevision) || request.expectedVisualRevision < 0))
        || (spec?.companion && (spec.companion !== 'campaign' || request.scope === 'campaign') && (!Number.isSafeInteger(request.expectedCompanionRevision) || request.expectedCompanionRevision < 0))
        || (request.scope === 'global' && spec?.companion && (request.chatId != null || request.expectedChatRevision != null
            || request.expectedCampaignRevision !== undefined || request.expectedTrackerRevision !== undefined
            || request.expectedCompanionRevision !== undefined))
        || request.messages !== undefined || !Array.isArray(request.tools) || request.tools.length
        || !request.policy || typeof request.policy !== 'object' || Array.isArray(request.policy) || Object.keys(request.policy).length) fail();
    spec.validate(request.intent, request.scope);
    return spec;
}
