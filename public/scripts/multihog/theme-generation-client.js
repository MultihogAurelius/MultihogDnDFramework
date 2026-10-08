import { resolveUtilityGenerationProfile } from '../generation-client.js';
import { runUtilityGeneration } from './utility-generation-client.js';

/** The browser submits intent; the durable server job owns prompts and output interpretation. */
export async function generateTrackerTheme({ description, iterate, view, headers }) {
    const profile = await resolveUtilityGenerationProfile({ settings: view.value, headers, profileKey: 'theme-wizard' });
    const run = await runUtilityGeneration({
        callerId: 'theme-wizard', purpose: 'Theme Wizard', scope: 'global',
        profileId: profile.id, expectedProfileRevision: profile.revision, expectedGlobalRevision: view.revision,
        intent: { kind: 'tracker-theme', description, iterate: !!iterate }, headers,
    });
    if (!run.output?.theme || typeof run.output.theme !== 'object') throw new Error('The server returned no validated theme.');
    return run.output.theme;
}
