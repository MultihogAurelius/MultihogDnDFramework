import { resolveUtilityGenerationProfile } from '../generation-client.js';
import { runUtilityGeneration } from './utility-generation-client.js';

export async function generateModuleRevision({ kind, target, draft, description, context, headers }) {
    const custom = kind === 'custom-module-edit';
    if (!custom && kind !== 'stock-module-edit') throw new TypeError('Unknown module revision intent.');
    if (!custom && !context.chat) throw new Error('Load a campaign before revising its stock prompt.');
    const callerId = custom ? 'ui-custom-module-ai' : 'ui-stock-module-ai';
    const profile = await resolveUtilityGenerationProfile({ settings: context.globalView.value, headers, profileKey: callerId });
    const run = await runUtilityGeneration({ callerId, purpose: custom ? 'Custom Module Editor' : 'Stock Module Editor',
        scope: context.chat ? 'campaign' : 'global', chatId: context.chat?.chatId, expectedChatRevision: context.chat?.revision,
        expectedGlobalRevision: context.globalView.revision, expectedCampaignRevision: context.campaignView?.revision,
        profileId: profile.id, expectedProfileRevision: profile.revision, intent: { kind, target, description, draft }, headers });
    const result = custom ? run.output?.field : run.output?.prompt;
    if (!result || (custom ? typeof result !== 'object' : typeof result !== 'string')) throw new Error('The server returned no validated module revision.');
    return result;
}
