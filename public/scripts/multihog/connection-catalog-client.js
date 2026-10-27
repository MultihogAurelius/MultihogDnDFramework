import { appStateClient } from '../app-state-client.js';

/** The startup-aware UI calls this directly, never through the extension context or native select markup. */
export async function loadConnectionCatalog({ post = (...args) => appStateClient.post(...args) } = {}) {
    const response = await post('/api/multihog/connections/catalog', {});
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || 'Connections could not be listed.');
    if (!Array.isArray(value.profiles) || !Array.isArray(value.completionPresets)
        || value.profiles.some(row => !row || typeof row.id !== 'string' || !row.id || row.id.length > 160 || typeof row.name !== 'string' || row.name.length > 120 || !Number.isSafeInteger(row.revision) || row.revision < 1)
        || value.completionPresets.some(name => typeof name !== 'string' || !name || name.length > 256)
        || new Set(value.profiles.map(row => row.id)).size !== value.profiles.length || new Set(value.completionPresets).size !== value.completionPresets.length) {
        throw new Error('The connection catalog response is invalid.');
    }
    return { profiles: value.profiles.map(({ id, name, revision }) => ({ id, name, revision })), completionPresets: [...value.completionPresets] };
}
