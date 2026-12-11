import { generateUuid } from './uuid.js';
import { appStateClient } from '../app-state-client.js';
import { flushNativeSettingsSource } from '../native-settings-source.js';

/** Drain the sole native writer before asking SQLite for a bounded profile capture. */
export async function captureNativeGenerationProfile({ flush = flushNativeSettingsSource,
    post = (url, body) => appStateClient.post(url, body), uuid = generateUuid } = {}) {
    const revision = await flush();
    const response = await post('/api/multihog/profiles/native', { expectedRevision: revision });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'The native connection could not be captured.'), { code: result.code, status: response.status });
    if (result.nativeSettingsRevision !== revision || typeof result.provider !== 'string' || !result.config || !result.secretRefs) {
        throw new Error('The native connection capture is invalid.');
    }
    return { id: uuid(), expectedRevision: 0, provider: result.provider, config: result.config,
        secretRefs: result.secretRefs, nativeSettingsRevision: revision };
}
