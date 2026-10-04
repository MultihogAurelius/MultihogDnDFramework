import { generatePollinationsImage } from './image-service.js';

/** The browser connection is not the lifetime of an image request. */
export async function executeImageJob({ repository, job, directories, readSecret, signal, fetchImpl }) {
    try {
        const image = await generatePollinationsImage({ directories, readSecret, signal, fetchImpl,
            prompt: job.request.prompt, model: job.request.model, allowFallback: job.request.allowFallback });
        signal.throwIfAborted();
        return repository.images.complete({ jobId: job.id, leaseToken: job.leaseToken, image });
    } catch (error) {
        if (signal.aborted) return;
        // Do not log upstream errors, URLs, request headers, or a thrown secret-reader value.
        if (error.code === 'IMAGE_LEASE_CONFLICT') return;
        const code = ['IMAGE_GENERATION_FAILED', 'IMAGE_TIMEOUT', 'IMAGE_SECRET_REQUIRED'].includes(error.code)
            ? error.code : 'IMAGE_GENERATION_FAILED';
        const message = code === 'IMAGE_SECRET_REQUIRED' ? 'A Pollinations API key is required.'
            : code === 'IMAGE_TIMEOUT' ? 'Image generation timed out.'
                : 'Image generation failed; provider details withheld.';
        return repository.images.complete({ jobId: job.id, leaseToken: job.leaseToken, error: { code, message } });
    }
}
