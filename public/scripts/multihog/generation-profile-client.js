import { generateUuid } from './uuid.js';
import { multihogFetch } from './api-fetch.js';
/** Revisioned first-party profiles. Secret values never belong in this contract. */
export { selectableGenerationProfiles } from './connection-preferences-contract.js';
export async function listGenerationProfiles({ headers = {}, fetchImpl } = {}) {
    const response = await multihogFetch('/api/multihog/profiles', { headers, fetchImpl, cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Generation profiles could not be loaded.');
    return Array.isArray(result.profiles) ? result.profiles : [];
}

export async function saveGenerationProfile(profile, { headers = {}, fetchImpl } = {}) {
    return mutateProfile('save', profile, { headers, fetchImpl });
}

export async function deleteGenerationProfile(profile, { headers = {}, fetchImpl } = {}) {
    return mutateProfile('delete', { id: profile.id, expectedRevision: profile.revision,
        mutationId: profile.mutationId }, { headers, fetchImpl });
}

async function mutateProfile(action, profile, { headers, fetchImpl }) {
    const response = await multihogFetch('/api/multihog/profiles/' + action, {
        fetchImpl, method: 'POST', headers,
        body: JSON.stringify({ ...profile, mutationId: profile.mutationId || generateUuid() }),
    });
    const result = await response.json();
    if (!response.ok) {
        const error = new Error(result.error || 'The profile could not be ' + (action === 'delete' ? 'deleted.' : 'saved.'));
        Object.assign(error, { code: result.code, status: response.status });
        throw error;
    }
    return result;
}
