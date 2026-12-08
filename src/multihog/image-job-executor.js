import { generatePollinationsImage, requirePollinationsImageKey } from './image-service.js';
import { generateNativeExtensionImage, requireNativeImageConfig } from './native-image-service.js';
import { resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { collectUtilityOutput } from './utility-model-output.js';
import { parseGeneratedPortraitPrompt } from './portrait-generation.js';

/** The browser connection is not the lifetime of an image request. */
export async function executeImageJob({ repository, job, directories, readSecret, signal, fetchImpl, provider, invokeNativeEndpoint }) {
    const source = job.request.source || 'pollinations';
    try {
        if (job.request.promptRequest && !job.request.prompt) {
            if (source === 'native') requireNativeImageConfig(repository, directories, readSecret);
            else requirePollinationsImageKey(directories, readSecret);
            const request = job.request.promptRequest;
            if (!provider) throw Object.assign(new Error('Scene-art prompt provider unavailable.'), { code: 'IMAGE_GENERATION_FAILED' });
            resolveProviderEndpoint(request.profile);
            const secrets = resolveGenerationSecrets(directories, request.profile.secretRefs, { readSecret });
            const output = await collectUtilityOutput(provider, { purpose: 'Visual Prompt', runId: job.id,
                profile: request.profile, secrets, messages: request.messages, policy: request.policy, tools: [], stream: true, signal });
            const prompt = parseGeneratedPortraitPrompt(output.content);
            job = repository.images.checkpointPrompt({ jobId: job.id, leaseToken: job.leaseToken, prompt });
        }
        const image = source === 'native'
            ? await generateNativeExtensionImage({ repository, directories, readSecret, signal, fetchImpl,
                prompt: job.request.prompt, imageType: job.request.automatic ? 'location' : job.request.imageType,
                ...(invokeNativeEndpoint ? { invokeEndpoint: invokeNativeEndpoint } : {}) })
            : await generatePollinationsImage({ directories, readSecret, signal, fetchImpl,
                prompt: job.request.prompt, model: job.request.model, allowFallback: job.request.allowFallback });
        signal.throwIfAborted();
        return repository.images.complete({ jobId: job.id, leaseToken: job.leaseToken, image });
    } catch (error) {
        if (signal.aborted) return;
        // Do not log upstream errors, URLs, request headers, or a thrown secret-reader value.
        if (error.code === 'IMAGE_LEASE_CONFLICT') return;
        const code = ['IMAGE_GENERATION_FAILED', 'IMAGE_TIMEOUT', 'IMAGE_SECRET_REQUIRED', 'IMAGE_SOURCE_UNCONFIGURED', 'IMAGE_TARGET_CONFLICT'].includes(error.code)
            ? error.code : 'IMAGE_GENERATION_FAILED';
        const message = code === 'IMAGE_SECRET_REQUIRED'
            ? (source === 'native' ? 'An API key is required for the selected native Image Generation provider.' : 'A Pollinations API key is required.')
            : code === 'IMAGE_SOURCE_UNCONFIGURED' ? error.message
                : code === 'IMAGE_TIMEOUT' ? 'Image generation timed out.'
                    : 'Image generation failed; provider details withheld.';
        return repository.images.complete({ jobId: job.id, leaseToken: job.leaseToken, error: { code, message } });
    }
}
