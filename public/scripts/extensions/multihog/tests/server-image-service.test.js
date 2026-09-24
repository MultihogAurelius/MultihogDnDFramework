import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { generatePollinationsImage } from '../../../../../src/multihog/image-service.js';

function imageResponse(body = new Uint8Array([1, 2, 3]), type = 'image/png') {
    return new Response(body, { status: 200, headers: { 'content-type': type } });
}

describe('first-party server image service', () => {
    it('keeps the Pollinations credential in the server request header', async () => {
        const fetchImpl = vi.fn(async () => imageResponse());
        const result = await generatePollinationsImage({
            directories: {},
            prompt: 'a windswept ranger portrait',
            model: 'flux',
            readSecret: () => 'secret-value',
            fetchImpl,
        });
        const [url, options] = fetchImpl.mock.calls[0];
        expect(String(url)).not.toContain('secret-value');
        expect(options.headers.Authorization).toBe('Bearer secret-value');
        expect(result).toMatchObject({ contentType: 'image/png', model: 'flux' });
        expect([...result.content]).toEqual([1, 2, 3]);
    });

    it('falls back on the server without exposing provider responses', async () => {
        const fetchImpl = vi.fn()
            .mockResolvedValueOnce(new Response('provider detail', { status: 502 }))
            .mockResolvedValueOnce(imageResponse(new Uint8Array([9]), 'image/webp'));
        const result = await generatePollinationsImage({
            directories: {}, prompt: 'a city gate', model: 'premium-model',
            readSecret: () => 'secret-value', fetchImpl,
        });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(result.model).toBe('flux');
    });

    it('fails before dispatch when no server-side key exists', async () => {
        const fetchImpl = vi.fn();
        await expect(generatePollinationsImage({
            directories: {}, prompt: 'a city gate', readSecret: () => '', fetchImpl,
        })).rejects.toMatchObject({ code: 'IMAGE_SECRET_REQUIRED', status: 428 });
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('never returns a fetch exception containing a credential or prompt in fallback details', async () => {
        const secret = 'secret-value';
        const prompt = 'private portrait description';
        const fetchImpl = vi.fn(async () => {
            throw new Error(`Request failed for ${prompt} with Bearer ${secret}`);
        });
        let failure;
        try {
            await generatePollinationsImage({
                directories: {}, prompt, model: 'flux', readSecret: () => secret, fetchImpl,
            });
        } catch (error) {
            failure = error;
        }
        expect(failure).toMatchObject({ code: 'IMAGE_GENERATION_FAILED', status: 502 });
        expect(failure.details).toHaveLength(2);
        expect(failure.details.every(item => item.message === 'Image provider request failed; details withheld.')).toBe(true);
        expect(JSON.stringify(failure.details)).not.toContain(secret);
        expect(JSON.stringify(failure.details)).not.toContain(prompt);
    });

    it('contains no Pollinations key or authenticated provider URL in browser runtime state', () => {
        const portraits = readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        const defaults = readFileSync(new URL('../src/state/defaults.js', import.meta.url), 'utf8');
        expect(portraits).not.toContain('gen.pollinations.ai/image/');
        expect(portraits).not.toContain('pollinationsApiKey');
        expect(defaults).not.toContain('pollinationsApiKey');
        expect(portraits).toContain("fetch('/api/multihog/images/pollinations'");
    });
});
