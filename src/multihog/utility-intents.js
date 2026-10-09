import { MultihogStateError } from './errors.js';
import { buildThemeGenerationPayload, validateThemeIntent } from './theme-generation.js';
import { buildCustomFieldGenerationPayload, validateCustomFieldIntent } from './custom-field-generation.js';
import { buildModuleEditPayload, validateModuleEditIntent } from './module-generation.js';

const definitions = {
    'theme-wizard': { purpose: 'Theme Wizard', scopes: ['global'], kind: 'tracker-theme', error: 'INVALID_THEME_INTENT', validate: validateThemeIntent, build: buildThemeGenerationPayload },
    'custom-field-ai': { purpose: 'Custom Field Creator', scopes: ['global', 'campaign'], kind: 'custom-field', error: 'INVALID_CUSTOM_FIELD_INTENT', validate: validateCustomFieldIntent, build: buildCustomFieldGenerationPayload },
    'ui-custom-module-ai': { purpose: 'Custom Module Editor', scopes: ['global', 'campaign'], kind: 'custom-module-edit', error: 'INVALID_MODULE_EDIT_INTENT', validate: validateModuleEditIntent, build: buildModuleEditPayload },
    'ui-stock-module-ai': { purpose: 'Stock Module Editor', scopes: ['campaign'], kind: 'stock-module-edit', error: 'INVALID_MODULE_EDIT_INTENT', validate: validateModuleEditIntent, build: buildModuleEditPayload },
};

export function validateUtilityIntentRequest(request) {
    const registered = Object.hasOwn(definitions, request.callerId) ? definitions[request.callerId] : null;
    const spec = registered || Object.values(definitions).find(item => item.kind === request.intent?.kind);
    if (!spec && request.intent === undefined) return null;
    const fail = () => { throw new MultihogStateError('Intent jobs require matching identity, inspected revisions and server-owned prompt policy.', spec?.error || 'INVALID_UTILITY_INTENT', 400); };
    if (!spec || !request.intent || registered !== spec || request.purpose !== spec.purpose
        || !spec.scopes.includes(request.scope) || request.intent.kind !== spec.kind
        || !Number.isSafeInteger(request.expectedGlobalRevision) || request.expectedGlobalRevision < 0
        || (request.scope === 'campaign' && (!Number.isSafeInteger(request.expectedCampaignRevision) || request.expectedCampaignRevision < 0))
        || request.messages !== undefined || !Array.isArray(request.tools) || request.tools.length
        || !request.policy || typeof request.policy !== 'object' || Array.isArray(request.policy) || Object.keys(request.policy).length) fail();
    spec.validate(request.intent);
    return spec;
}
