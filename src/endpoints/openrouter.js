import express from 'express';
import fetch from 'node-fetch';
import mime from 'mime-types';
import { readSecret, SECRET_KEYS } from './secrets.js';
import { OPENROUTER_HEADERS } from '../constants.js';

export const router = express.Router();
const API_OPENROUTER = 'https://openrouter.ai/api/v1';
const IMAGES_ENDPOINT = '/images';
const CHAT_COMPLETIONS_ENDPOINT = '/chat/completions';

router.post('/models/providers', async (req, res) => {
    try {
        const { model } = req.body;
        const response = await fetch(`${API_OPENROUTER}/models/${model}/endpoints`, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
            },
        });

        if (!response.ok) {
            return res.json([]);
        }

        /** @type {any} */
        const data = await response.json();
        const endpoints = data?.data?.endpoints || [];
        const providerNames = endpoints.map(e => e.provider_name);

        return res.json(providerNames);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

/**
 * @param {string} endpoint OpenRouter model catalog path with any query parameters
 * @returns {Promise<any[]>} Models from the catalog
 */
async function fetchModelCatalog(endpoint) {
    const response = await fetch(`${API_OPENROUTER}${endpoint}`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
    });

    if (!response.ok) {
        console.warn('OpenRouter API request failed', response.statusText);
        return [];
    }

    /** @type {any} */
    const data = await response.json();

    if (!Array.isArray(data?.data)) {
        console.warn('OpenRouter API response was not an array');
        return [];
    }

    return data.data;
}

/**
 * Fetches and filters models from OpenRouter API based on modality criteria.
 * @param {string} endpoint - The API endpoint to fetch from
 * @param {string} inputModality - Required input modality
 * @param {string} outputModality - Required output modality
 * @param {((model: any) => any) | null} [mapFn=null] - Optional mapping function to transform the results
 * @returns {Promise<any[]>} Filtered and/or mapped models
 */
async function fetchModelsByModality(endpoint, inputModality, outputModality, mapFn = null) {
    const models = await fetchModelCatalog(`${endpoint}?output_modalities=${encodeURIComponent(outputModality)}`);
    const filtered = models
        .filter(m => Array.isArray(m?.architecture?.input_modalities))
        .filter(m => m.architecture.input_modalities.includes(inputModality))
        .filter(m => Array.isArray(m?.architecture?.output_modalities))
        .filter(m => m.architecture.output_modalities.includes(outputModality))
        .sort((a, b) => a?.id && b?.id ? a.id.localeCompare(b.id) : 0);

    return typeof mapFn === 'function' ? filtered.map(mapFn) : filtered;
}

async function fetchDedicatedImageModels() {
    try {
        return await fetchModelCatalog(`${IMAGES_ENDPOINT}/models`);
    } catch (error) {
        console.warn('OpenRouter image model discovery failed', error);
        return [];
    }
}

router.post('/models/multimodal', async (_req, res) => {
    try {
        const models = await fetchModelsByModality('/models', 'image', 'text', m => m.id);
        return res.json(models);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

router.post('/models/embedding', async (_req, res) => {
    try {
        const models = await fetchModelsByModality('/models', 'text', 'embeddings', m => ({ id: m.id, name: m.name }));
        return res.json(models);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

router.post('/models/image', async (_req, res) => {
    try {
        const [dedicatedModels, chatModels] = await Promise.all([
            fetchDedicatedImageModels(),
            fetchModelsByModality('/models', 'text', 'image'),
        ]);
        const models = new Map([...chatModels, ...dedicatedModels]
            .filter(model => typeof model?.id === 'string')
            .map(model => [model.id, model]));
        const options = [...models.values()]
            .filter(model => model.architecture?.input_modalities?.includes('text'))
            .filter(model => !(model.supported_parameters?.input_references?.min > 0))
            .map(model => ({ value: model.id, text: model.name || model.id }))
            .sort((a, b) => a.value.localeCompare(b.value));
        return res.json(options);
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

router.post('/credits', async (req, res) => {
    try {
        const key = readSecret(req.user.directories, SECRET_KEYS.OPENROUTER);

        if (!key) {
            console.warn('OpenRouter API key not found');
            return res.sendStatus(400);
        }

        const response = await fetch(`${API_OPENROUTER}/credits`, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'Authorization': `Bearer ${key}`,
            },
        });

        if (!response.ok) {
            console.warn('OpenRouter credits request failed', response.statusText);
            return res.sendStatus(500);
        }

        /** @type {any} */
        const data = await response.json();
        const totalCredits = data.data?.total_credits ?? 0;
        const totalUsage = data.data?.total_usage ?? 0;
        const remaining = totalCredits - totalUsage;

        return res.json({ remaining, total_credits: totalCredits, total_usage: totalUsage });
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});

/**
 * @param {number} status HTTP status from OpenRouter
 * @param {string} body OpenRouter error response body
 * @param {string} endpoint Alternate generation endpoint
 * @returns {boolean} Whether OpenRouter explicitly directs the request to the alternate endpoint
 */
function shouldRetryImageGeneration(status, body, endpoint) {
    // Generic routing or provider errors may come from a generation that already started.
    if (![400, 404, 405].includes(status)) {
        return false;
    }

    try {
        const message = JSON.parse(body)?.error?.message;
        const directive = `use the /api/v1${endpoint} endpoint instead`;
        return typeof message === 'string' && message.toLowerCase().split(/[.!?\n]/).some(sentence => sentence.trim() === directive);
    } catch {
        return false;
    }
}

router.post('/image/generate', async (req, res) => {
    try {
        const key = readSecret(req.user.directories, SECRET_KEYS.OPENROUTER);

        if (!key) {
            console.warn('OpenRouter API key not found');
            return res.status(400).json({ error: 'OpenRouter API key not found' });
        }

        console.debug('OpenRouter image generation request', req.body);

        const { model, prompt } = req.body;

        if (!model || !prompt) {
            return res.status(400).json({ error: 'Model and prompt are required' });
        }

        const aspectRatio = req.body.aspect_ratio || '1:1';
        const dedicatedModels = await fetchDedicatedImageModels();
        let endpoint = dedicatedModels.some(m => m?.id === model) ? IMAGES_ENDPOINT : CHAT_COMPLETIONS_ENDPOINT;
        const sendRequest = (path) => fetch(`${API_OPENROUTER}${path}`, {
            method: 'POST',
            headers: {
                ...OPENROUTER_HEADERS,
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${key}`,
            },
            body: JSON.stringify(path === IMAGES_ENDPOINT ? {
                model,
                prompt,
                aspect_ratio: aspectRatio,
                response_format: 'b64_json',
            } : {
                model,
                messages: [{ role: 'user', content: prompt }],
                modalities: ['image'],
                image_config: { aspect_ratio: aspectRatio },
            }),
        });

        let response = await sendRequest(endpoint);
        if (!response.ok) {
            const error = await response.text();
            console.warn('OpenRouter image generation failed', error);
            const alternateEndpoint = endpoint === IMAGES_ENDPOINT ? CHAT_COMPLETIONS_ENDPOINT : IMAGES_ENDPOINT;
            if (!shouldRetryImageGeneration(response.status, error, alternateEndpoint)) {
                return res.sendStatus(500);
            }

            endpoint = alternateEndpoint;
            response = await sendRequest(endpoint);
            if (!response.ok) {
                console.warn('OpenRouter image generation failed', await response.text());
                return res.sendStatus(500);
            }
        }

        /** @type {any} */
        const data = await response.json();

        let mimeType;
        let image;
        if (endpoint === IMAGES_ENDPOINT) {
            ({ media_type: mimeType, b64_json: image } = data?.data?.[0] ?? {});
        } else {
            const imageUrl = data?.choices?.[0]?.message?.images?.[0]?.image_url?.url;
            [, mimeType, image] = /^data:(.+);base64,(.+)$/.exec(imageUrl) ?? [];
        }
        if (typeof image !== 'string' || !image.trim()) {
            console.warn('No base64 image found in OpenRouter response', endpoint);
            return res.sendStatus(500);
        }

        return res.json({ format: mime.extension(mimeType) || 'png', image });
    } catch (error) {
        console.error(error);
        return res.sendStatus(500);
    }
});
