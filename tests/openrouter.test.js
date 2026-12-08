import { afterAll, beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import { once } from 'node:events';

const fetchMock = jest.fn();
const readSecretMock = jest.fn();
jest.unstable_mockModule('node-fetch', () => ({ default: fetchMock }));
jest.unstable_mockModule('../src/endpoints/secrets.js', () => ({
    readSecret: readSecretMock,
    SECRET_KEYS: { OPENROUTER: 'api_key_openrouter' },
}));

const api = 'https://openrouter.ai/api/v1';
const fluxModel = {
    id: 'black-forest-labs/flux-3-image-klein',
    name: 'FLUX 3 Image Klein',
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['image'] },
};
const chatModel = { ...fluxModel, id: 'example/chat-image', name: 'Chat Image' };
const prompt = 'A watercolor of a lighthouse';
const image = 'AQID';
const dedicatedResponse = () => Response.json({ data: [{ b64_json: image, media_type: 'image/webp' }] });
const chatResponse = () => Response.json({ choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${image}` } }] } }] });

describe('OpenRouter images', () => {
    let server;
    let baseUrl;

    beforeAll(async () => {
        const { router } = await import('../src/endpoints/openrouter.js');
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.user = { directories: {} };
            next();
        });
        app.use('/api/openrouter', router);
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        baseUrl = `http://127.0.0.1:${server.address().port}/api/openrouter`;
    });

    afterAll(async () => {
        if (server) {
            server.close();
            await once(server, 'close');
        }
    });

    beforeEach(() => {
        fetchMock.mockReset();
        readSecretMock.mockReset().mockReturnValue('test-key');
    });

    const generate = (model = fluxModel.id, aspectRatio) => fetch(`${baseUrl}/image/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, aspect_ratio: aspectRatio }),
    });

    test('lists both catalogs and filters out models that require image references', async () => {
        const editModel = {
            ...fluxModel,
            id: 'example/edit-only',
            supported_parameters: { input_references: { min: 1 } },
        };
        fetchMock.mockResolvedValueOnce(Response.json({ data: [fluxModel, editModel] }));
        fetchMock.mockResolvedValueOnce(Response.json({ data: [chatModel, fluxModel, editModel] }));

        const result = await fetch(`${baseUrl}/models/image`, { method: 'POST' });

        expect(result.status).toBe(200);
        expect(await result.json()).toEqual([fluxModel, chatModel].map(m => ({ value: m.id, text: m.name })));
        expect(fetchMock).toHaveBeenCalledWith(`${api}/images/models`, expect.objectContaining({ method: 'GET' }));
        expect(fetchMock).toHaveBeenCalledWith(`${api}/models?output_modalities=image`, expect.objectContaining({ method: 'GET' }));
    });

    test('routes FLUX 3 Image Klein to the Images API and returns its reported format', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ data: [fluxModel] }));
        fetchMock.mockResolvedValueOnce(dedicatedResponse());

        const result = await generate(fluxModel.id, '16:9');

        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ format: 'webp', image });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenNthCalledWith(2, `${api}/images`, expect.objectContaining({
            method: 'POST',
            headers: expect.objectContaining({ Authorization: 'Bearer test-key', 'Content-Type': 'application/json' }),
        }));
        expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
            model: fluxModel.id, prompt, aspect_ratio: '16:9', response_format: 'b64_json',
        });
    });

    test('preserves chat completions for models outside the Images API catalog', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ data: [fluxModel] }));
        fetchMock.mockResolvedValueOnce(chatResponse());

        const result = await generate(chatModel.id);

        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ format: 'png', image });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[1][0]).toBe(`${api}/chat/completions`);
        expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
            model: chatModel.id,
            messages: [{ role: 'user', content: prompt }],
            modalities: ['image'],
            image_config: { aspect_ratio: '1:1' },
        });
    });

    test.each([
        [[], 'chat/completions', 'images', dedicatedResponse, 'webp'],
        [[fluxModel], 'images', 'chat/completions', chatResponse, 'png'],
    ])('changes endpoints once when OpenRouter explicitly directs it', async (models, first, second, success, format) => {
        fetchMock.mockResolvedValueOnce(Response.json({ data: models }));
        fetchMock.mockResolvedValueOnce(Response.json({
            error: { message: `This model cannot be used with the ${first} endpoint.\nUse the /api/v1/${second} endpoint instead.` },
        }, { status: 404 }));
        fetchMock.mockResolvedValueOnce(success());

        const result = await generate();

        expect(result.status).toBe(200);
        expect(await result.json()).toEqual({ format, image });
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${api}/images/models`, `${api}/${first}`, `${api}/${second}`]);
    });

    test.each([
        [401, 'Invalid API key'],
        [402, 'Insufficient credits'],
        [404, `No endpoint found for model "${fluxModel.id}"`],
        [404, 'Do not use the /api/v1/chat/completions endpoint instead.'],
        [429, 'Rate limit exceeded'],
        [502, 'Use the /api/v1/chat/completions endpoint instead.'],
    ])('does not retry HTTP %i generation errors without endpoint rejection', async (status, message) => {
        fetchMock.mockResolvedValueOnce(Response.json({ data: [fluxModel] }));
        fetchMock.mockResolvedValueOnce(Response.json({ error: { message } }, { status }));

        const result = await generate();

        expect(result.status).toBe(500);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('does not retry a successful response with no inline image', async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ data: [fluxModel] }));
        fetchMock.mockResolvedValueOnce(Response.json({ data: [{ media_type: 'image/jpeg' }] }));

        const result = await generate();

        expect(result.status).toBe(500);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('requires a configured key before contacting OpenRouter', async () => {
        readSecretMock.mockReturnValue('');

        const result = await generate();

        expect(result.status).toBe(400);
        expect(await result.json()).toEqual({ error: 'OpenRouter API key not found' });
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
