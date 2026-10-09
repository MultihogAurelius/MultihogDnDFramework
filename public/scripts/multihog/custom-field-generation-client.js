import { resolveUtilityGenerationProfile } from '../generation-client.js';
import { runUtilityGeneration } from './utility-generation-client.js';

export async function generateCustomField({ description, view, context = null, headers }) {
    const profile = await resolveUtilityGenerationProfile({ settings: view.value, headers, profileKey: 'custom-field-ai' });
    const run = await runUtilityGeneration({ callerId: 'custom-field-ai', purpose: 'Custom Field Creator', scope: context?.chat ? 'campaign' : 'global',
        chatId: context?.chat?.chatId, expectedChatRevision: context?.chat?.revision, expectedCampaignRevision: context?.campaignView?.revision,
        profileId: profile.id, expectedProfileRevision: profile.revision, expectedGlobalRevision: view.revision,
        intent: { kind: 'custom-field', description }, headers });
    if (!run.output?.field || typeof run.output.field !== 'object') throw new Error('The server returned no validated custom field.');
    return run.output.field;
}
