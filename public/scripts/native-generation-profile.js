import { getRequestHeaders, main_api } from '../script.js';
import { getChatCompletionModel, oai_settings } from './openai.js';
import { getPresetManager } from './preset-manager.js';
import { resolveUtilityGenerationProfile } from './generation-client.js';

/** Snapshot native connection choices without going through the extension API. */
export function resolveNativeUtilityProfile(options = {}) {
    return resolveUtilityGenerationProfile({
        ...options,
        headers: options.headers ?? getRequestHeaders(),
        context: { mainApi: main_api, chatCompletionSettings: oai_settings, getChatCompletionModel, getPresetManager },
    });
}
