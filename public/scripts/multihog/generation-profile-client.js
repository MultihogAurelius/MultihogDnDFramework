/** Revisioned first-party profiles. Secret values never belong in this contract. */
export async function listGenerationProfiles({ headers = {}, fetchImpl = globalThis.fetch } = {}) {
    const response = await fetchImpl('/api/multihog/profiles', { headers, cache: 'no-store' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Generation profiles could not be loaded.');
    return Array.isArray(result.profiles) ? result.profiles : [];
}

export async function saveGenerationProfile(profile, { headers = {}, fetchImpl = globalThis.fetch } = {}) {
    return mutateProfile('save', profile, { headers, fetchImpl });
}

export async function deleteGenerationProfile(profile, { headers = {}, fetchImpl = globalThis.fetch } = {}) {
    return mutateProfile('delete', { id: profile.id, expectedRevision: profile.revision,
        mutationId: profile.mutationId }, { headers, fetchImpl });
}

async function mutateProfile(action, profile, { headers, fetchImpl }) {
    const response = await fetchImpl('/api/multihog/profiles/' + action, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...profile, mutationId: profile.mutationId || crypto.randomUUID() }),
    });
    const result = await response.json();
    if (!response.ok) {
        const error = new Error(result.error || 'The profile could not be ' + (action === 'delete' ? 'deleted.' : 'saved.'));
        Object.assign(error, { code: result.code, status: response.status });
        throw error;
    }
    return result;
}

/** Automatic snapshots are implementation details, not selectable configuration bundles. */
export function selectableGenerationProfiles(profiles) {
    return profiles.filter(profile => !/^st-(?:connection$|agent-|utility-|combat-)/.test(profile.id));
}
