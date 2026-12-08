import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { executeImageJob } from '../src/multihog/image-job-executor.js';
import { generateNativeExtensionImage, requireNativeImageConfig } from '../src/multihog/native-image-service.js';
import { SECRET_KEYS } from '../src/secret-keys.js';
import { setConfigFilePath } from '../src/util.js';

// Minimal valid 1x1 PNG bytes
const SAMPLE_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
);
const SAMPLE_PNG_B64 = SAMPLE_PNG.toString('base64');
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const SAMPLE_JPEG_B64 = SAMPLE_JPEG.toString('base64');

describe('native Image Generation extension server support', () => {
    let directories, app, chats, lore, repository, chat, profile, nativeRevision = 0, turn = 0;
    const servers = [];

    beforeEach(() => {
        nativeRevision = 0;
        turn = 0;
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-image-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
            comfyWorkflows: path.join(root, 'user', 'workflows'),
        };
        Object.values(directories).forEach(dir => fs.mkdirSync(dir, { recursive: true }));
        app = new AppStateRepository(root);
        lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repository = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'narrator', name: 'NativeArt', messages: [], mutationId: 'create' });
        profile = repository.saveGenerationProfile({
            name: 'Narrator', provider: 'openrouter', config: { model: 'native/art' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile',
        });
    });

    afterEach(async () => {
        while (servers.length) {
            await new Promise(resolve => servers.pop().close(resolve));
        }
        repository?.close();
        chats?.close();
        lore?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function saveNativeSettings(value) {
        const saved = app.commitDocument({
            type: 'native-settings',
            key: 'current',
            expectedRevision: nativeRevision,
            mutationId: `native-${nativeRevision + 1}`,
            value,
        });
        nativeRevision = saved.revision;
        return saved;
    }

    function configureGlobal(values) {
        const current = repository.getStoredComponent('global', 'current', 'global-config');
        repository.commitComponent({
            scope: 'global', scopeId: 'current', component: 'global-config',
            expectedRevision: current.revision, mutationId: `global-${current.revision}`,
            operations: Object.entries(values).map(([p, v]) => ({ type: 'set', path: p, value: v })),
        });
    }

    function startMockServer(handler) {
        return new Promise((resolve, reject) => {
            const server = http.createServer(handler);
            server.on('error', reject);
            server.listen(0, '127.0.0.1', () => {
                servers.push(server);
                const { port } = server.address();
                resolve(`http://127.0.0.1:${port}`);
            });
        });
    }

    test('requireNativeImageConfig validates backend configuration, video models, and required secrets', () => {
        expect(() => requireNativeImageConfig(repository)).toThrow(expect.objectContaining({ code: 'IMAGE_SOURCE_UNCONFIGURED' }));

        saveNativeSettings({ extension_settings: { sd: { source: 'extras' } } });
        expect(() => requireNativeImageConfig(repository)).toThrow(expect.objectContaining({ code: 'IMAGE_SOURCE_UNCONFIGURED' }));

        saveNativeSettings({ extension_settings: { sd: { source: 'auto', auto_url: '' } } });
        expect(() => requireNativeImageConfig(repository)).toThrow(expect.objectContaining({ code: 'IMAGE_SOURCE_UNCONFIGURED' }));

        saveNativeSettings({ extension_settings: { sd: { source: 'comfy', comfy_type: 'standard', comfy_url: 'http://127.0.0.1:8188', comfy_workflow: '' } } });
        expect(() => requireNativeImageConfig(repository)).toThrow(expect.objectContaining({ code: 'IMAGE_SOURCE_UNCONFIGURED' }));

        saveNativeSettings({ extension_settings: { sd: { source: 'openai', model: 'sora-2' } } });
        expect(() => requireNativeImageConfig(repository, directories, () => 'sk-test')).toThrow(expect.objectContaining({ code: 'IMAGE_SOURCE_UNCONFIGURED' }));

        saveNativeSettings({ extension_settings: { sd: { source: 'google', model: 'veo-3.1-generate-preview' } } });
        expect(() => requireNativeImageConfig(repository, directories, () => 'g-test')).toThrow(expect.objectContaining({ code: 'IMAGE_SOURCE_UNCONFIGURED' }));

        saveNativeSettings({ extension_settings: { sd: { source: 'openai', model: 'dall-e-3' } } });
        expect(() => requireNativeImageConfig(repository, directories, () => '')).toThrow(expect.objectContaining({ code: 'IMAGE_SECRET_REQUIRED' }));
        expect(requireNativeImageConfig(repository, directories, (_d, key) => (key === SECRET_KEYS.OPENAI ? 'sk-ok' : '')).sd.source).toBe('openai');

        saveNativeSettings({
            extension_settings: { sd: { source: 'workersai', model: '@cf/stabilityai/stable-diffusion-xl-base-1.0' } },
            oai_settings: { workers_ai_account_id: '' },
        });
        expect(() => requireNativeImageConfig(repository, directories, () => 'cf-key')).toThrow(expect.objectContaining({ code: 'IMAGE_SOURCE_UNCONFIGURED' }));
    });

    test('translates ComfyUI workflow (including JSON-encoded workflow response), placeholders, and RunPod serverless', async () => {
        saveNativeSettings({
            extension_settings: {
                sd: {
                    source: 'comfy',
                    comfy_type: 'standard',
                    comfy_url: 'http://127.0.0.1:8188',
                    comfy_workflow: 'portrait.json',
                    prompt_prefix: 'masterpiece',
                    negative_prompt: 'blurry',
                    model: 'juggernaut.safetensors',
                    vae: 'vae.safetensors',
                    sampler: 'euler',
                    scheduler: 'normal',
                    steps: 24,
                    scale: 6.5,
                    width: 768,
                    height: 1024,
                    seed: 42,
                    clip_skip: 2,
                    comfy_placeholders: [{ find: 'style_tag', replace: 'oil painting' }],
                },
            },
        });
        const calls = [];
        const rawWorkflow = JSON.stringify({
            3: { inputs: { seed: '%seed%', steps: '%steps%', cfg: '%scale%', sampler_name: '%sampler%', scheduler: '%scheduler%', denoise: '%denoise%' } },
            4: { inputs: { ckpt_name: '%model%', vae_name: '%vae%', stop_at_clip_layer: '%clip_skip%' } },
            6: { inputs: { text: '%prompt%', style: '%style_tag%' } },
            7: { inputs: { text: '%negative_prompt%', width: '%width%', height: '%height%' } },
        });
        const invokeEndpoint = async ({ routerKey, path: routePath, body }) => {
            calls.push({ routerKey, path: routePath, body });
            if (routePath === '/comfy/workflow') {
                // Mirror real /api/sd/comfy/workflow which calls response.send(JSON.stringify(data))
                return { ok: true, status: 200, body: JSON.stringify(rawWorkflow) };
            }
            return { ok: true, status: 200, body: { format: 'png', data: SAMPLE_PNG_B64 } };
        };

        const image = await generateNativeExtensionImage({
            repository, directories, prompt: 'a knight in rain', invokeEndpoint,
        });
        expect(image).toMatchObject({ contentType: 'image/png', model: 'juggernaut.safetensors' });
        expect(Buffer.compare(image.content, SAMPLE_PNG)).toBe(0);
        expect(calls[0]).toEqual({ routerKey: 'sd', path: '/comfy/workflow', body: { file_name: 'portrait.json' } });
        expect(calls[1].path).toBe('/comfy/generate');
        const submitted = JSON.parse(calls[1].body.prompt).prompt;
        expect(submitted['3'].inputs).toMatchObject({ seed: 42, steps: 24, cfg: 6.5, sampler_name: 'euler', scheduler: 'normal' });
        expect(submitted['4'].inputs).toMatchObject({ ckpt_name: 'juggernaut.safetensors', vae_name: 'vae.safetensors', stop_at_clip_layer: -2 });
        expect(submitted['6'].inputs).toEqual({ text: 'masterpiece, a knight in rain', style: 'oil painting' });
        expect(submitted['7'].inputs).toEqual({ text: 'blurry', width: 768, height: 1024 });
    });

    test('translates cloud providers (OpenAI, Google, NovelAI, OpenRouter) and sniffs image content type', async () => {
        // OpenAI DALL-E 3 portrait orientation + prefix macro
        saveNativeSettings({
            extension_settings: {
                sd: {
                    source: 'openai', model: 'dall-e-3', width: 512, height: 768,
                    prompt_prefix: 'Painted style: {prompt}', openai_quality: 'hd', openai_style: 'natural',
                },
            },
        });
        let captured;
        const oai = await generateNativeExtensionImage({
            repository, directories, prompt: 'elven ranger', readSecret: () => 'sk-test',
            invokeEndpoint: async (req) => {
                captured = req;
                return { ok: true, status: 200, body: { data: [{ b64_json: SAMPLE_JPEG_B64 }] } };
            },
        });
        expect(captured.routerKey).toBe('openai');
        expect(captured.path).toBe('/generate-image');
        expect(captured.body).toMatchObject({
            prompt: 'Painted style: elven ranger', model: 'dall-e-3', size: '1024x1792',
            quality: 'hd', style: 'natural', response_format: 'b64_json',
        });
        expect(oai.contentType).toBe('image/jpeg');

        // NovelAI with Anlas guard + invalid scheduler fallback
        saveNativeSettings({
            extension_settings: {
                sd: {
                    source: 'novel', model: 'nai-diffusion-3', sampler: 'k_euler', scheduler: 'unsupported',
                    steps: 40, width: 1536, height: 1536, novel_anlas_guard: true, novel_sm: true, novel_sm_dyn: true,
                },
            },
        });
        const nai = await generateNativeExtensionImage({
            repository, directories, prompt: 'tavern hearth', readSecret: () => 'nai-key',
            invokeEndpoint: async (req) => {
                captured = req;
                return { ok: true, status: 200, body: SAMPLE_PNG_B64 };
            },
        });
        expect(captured.routerKey).toBe('novelai');
        expect(captured.body.scheduler).toBe('karras');
        expect(captured.body.steps).toBe(28);
        expect(captured.body.width * captured.body.height).toBeLessThanOrEqual(1024 * 1024);
        expect(nai.contentType).toBe('image/png');
    });

    test('native jobs apply the selected preset per subject or preview without changing general dimensions', async () => {
        saveNativeSettings({ extension_settings: { sd: {
            source: 'auto', width: 640, height: 960,
            multihog_portrait_resolution: '768x768', multihog_location_resolution: '1728x960',
        } } });
        repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
            mutationId: 'player', operations: [{ type: 'set', path: 'playerCharacter', value: { name: 'Sera', bio: 'Captain' } }] });
        const { subject } = chats.resolveVisualSubject({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: { kind: 'player' }, mutationId: 'inspect-portrait' });
        const cases = [
            { input: { imageType: 'location' }, width: 1728, height: 960, applied: false },
            { input: { imageType: 'location', chatId: chat.chatId, expectedChatRevision: chat.revision, expectedVisualRevision: 0,
                target: { subjectId: subject.id, subjectChecksum: subject.checksum } }, width: 768, height: 768, applied: true },
            { input: {}, width: 640, height: 960, applied: false },
        ];
        for (const [index, { input, width, height, applied }] of cases.entries()) {
            repository.images.queue({ source: 'native', prompt: 'A painted scene', mutationId: `preset-${index}`, ...input });
            const result = await executeImageJob({ repository, job: repository.images.claim(), directories, signal: new AbortController().signal,
                invokeNativeEndpoint: async ({ body }) => {
                    expect(body).toMatchObject({ width, height });
                    return { ok: true, status: 200, body: { images: [SAMPLE_PNG_B64] } };
                } });
            expect(result).toMatchObject({ status: 'succeeded', output: { applied } });
        }
        expect(requireNativeImageConfig(repository).sd).toMatchObject({ width: 640, height: 960 });
    });

    test.each([['portrait', '1:1'], ['location', '16:9']])('legacy settings use the %s preset by default on OpenRouter', async (imageType, aspectRatio) => {
        saveNativeSettings({ extension_settings: { sd: { source: 'openrouter', model: 'google/gemini-3.1-flash-lite-image', width: 512, height: 768 } } });
        await generateNativeExtensionImage({ repository, directories, imageType, prompt: 'A painted scene', readSecret: () => 'or-key',
            invokeEndpoint: async ({ body }) => {
                expect(body.aspect_ratio).toBe(aspectRatio);
                return { ok: true, status: 200, body: { image: SAMPLE_JPEG_B64 } };
            } });
    });

    test('real Express stableDiffusionRouter works end-to-end against local A1111 and ComfyUI mock servers', async () => {
        const configPath = path.join(directories.root, 'config.yaml');
        fs.writeFileSync(configPath, 'allowKeysExposure: false\n', 'utf8');
        setConfigFilePath(configPath);
        // 1. A1111 / Forge mock server
        let a1111Body = null;
        const a1111Url = await startMockServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                if (req.url === '/sdapi/v1/options') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ sd_vae: 'Automatic' }));
                    return;
                }
                if (req.url === '/sdapi/v1/txt2img') {
                    a1111Body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ images: [SAMPLE_PNG_B64] }));
                    return;
                }
                res.writeHead(404);
                res.end();
            });
        });

        saveNativeSettings({
            extension_settings: {
                sd: {
                    source: 'auto', auto_url: a1111Url, prompt_prefix: 'high detail', negative_prompt: 'lowres',
                    sampler: 'Euler a', steps: 18, scale: 7, width: 512, height: 512, vae: 'Automatic',
                },
            },
        });
        const a1111Image = await generateNativeExtensionImage({
            repository, directories, prompt: 'stone lighthouse',
        });
        expect(a1111Image.contentType).toBe('image/png');
        expect(Buffer.compare(a1111Image.content, SAMPLE_PNG)).toBe(0);
        expect(a1111Body.prompt).toBe('high detail, stone lighthouse');
        expect(a1111Body.negative_prompt).toBe('lowres');

        // 2. ComfyUI mock server + real workflow file in directories.comfyWorkflows
        fs.writeFileSync(
            path.join(directories.comfyWorkflows, 'test_workflow.json'),
            JSON.stringify({ 1: { inputs: { text: '%prompt%', seed: '%seed%' } } }),
            'utf8',
        );
        let comfySubmitted = null;
        const comfyUrl = await startMockServer((req, res) => {
            const chunks = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => {
                if (req.url === '/prompt') {
                    comfySubmitted = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ prompt_id: 'prompt-1' }));
                    return;
                }
                if (req.url === '/history/prompt-1') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        'prompt-1': {
                            status: { status_str: 'success' },
                            outputs: { 9: { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } },
                        },
                    }));
                    return;
                }
                if (req.url.startsWith('/view?')) {
                    res.writeHead(200, { 'content-type': 'image/png' });
                    res.end(SAMPLE_PNG);
                    return;
                }
                res.writeHead(404);
                res.end();
            });
        });

        saveNativeSettings({
            extension_settings: {
                sd: {
                    source: 'comfy', comfy_type: 'standard', comfy_url: comfyUrl,
                    comfy_workflow: 'test_workflow.json', seed: 1234, model: 'flux-dev',
                },
            },
        });
        const comfyImage = await generateNativeExtensionImage({
            repository, directories, prompt: 'lantern alley',
        });
        expect(comfyImage).toMatchObject({ contentType: 'image/png', model: 'flux-dev' });
        expect(Buffer.compare(comfyImage.content, SAMPLE_PNG)).toBe(0);
        expect(comfySubmitted.prompt['1'].inputs).toEqual({ text: 'lantern alley', seed: 1234 });
    });

    test('durable image jobs and automatic scene-art execute via native source and fail cleanly when unconfigured', async () => {
        const entryId = lore.commitEntries({
            scopeId: chat.chatId, mutationId: 'loc-entry',
            operations: [{ op: 'create', book: 'World', category: 'LOC', label: 'City :: Harbor', content: 'Misty piers.', keys: ['Harbor'] }],
        }).created[0].id;

        saveNativeSettings({
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'native/art' },
            extension_settings: { sd: { source: 'extras' } },
        });
        configureGlobal({
            enabled: true, enablePortraits: true, locationImages: true,
            portraitAutoGenerateSceneView: true, portraitConnectionSource: 'default',
            portraitGeneratorSource: 'native',
        });

        // Trigger real server-side scene-art handoff
        const n = ++turn;
        chat = chats.getChat(chat.chatId);
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: `queue-${n}`, profileId: profile.id, userMessage: { is_user: true, name: 'Player', mes: 'Look around.' },
        });
        new GenerationCoordinator(repository).runOnce();
        const narrator = repository.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({
            runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: `reply-${n}`, payload: { is_user: false, name: 'Narrator', mes: 'Fog rolls in. (Location: City :: Harbor)' },
        });
        repository.database.prepare("UPDATE multihog_generation_jobs SET status = 'succeeded' WHERE run_id = ? AND kind <> 'world-progression-recheck'").run(queued.runId);
        const barrier = repository.claimNextJob({ kinds: ['world-progression-recheck'] });
        repository.completeJob({ jobId: barrier.id, leaseToken: barrier.leaseToken, output: { skipped: true } });

        // First attempt: native source is 'extras' -> skips prompt LLM and fails once with IMAGE_SOURCE_UNCONFIGURED
        let promptCalls = 0;
        const job = repository.images.claim();
        expect(job.request.source).toBe('native');
        const failed = await executeImageJob({
            repository, job, directories, readSecret: () => 'openrouter-key',
            provider: { async *dispatch() { promptCalls++; yield { text: 'Misty harbor' }; } },
            signal: new AbortController().signal,
        });
        expect(promptCalls).toBe(0);
        expect(failed).toMatchObject({ status: 'failed', attempts: 1, retryable: true, error: { code: 'IMAGE_SOURCE_UNCONFIGURED' } });
        expect(repository.images.claim({ now: Date.now() + 60_000 })).toBeNull();

        // Configure a valid native backend, retry the failed job, and run via GenerationCoordinator
        saveNativeSettings({
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'native/art' },
            extension_settings: { sd: { source: 'auto', auto_url: 'http://127.0.0.1:7860', model: 'sdxl-base', multihog_location_resolution: '1280x720' } },
        });
        repository.images.control({ jobId: failed.id, expectedRevision: failed.revision, action: 'retry', mutationId: 'retry-native' });

        const coordinator = new GenerationCoordinator(repository, {
            chats,
            directories,
            readSecret: () => 'openrouter-key',
            provider: { async *dispatch() { promptCalls++; yield { type: 'delta', text: 'A misty harbor with wooden piers at dawn.' }; yield { type: 'done' }; } },
            invokeNativeEndpoint: async ({ body }) => {
                expect(body).toMatchObject({ width: 1280, height: 720 });
                return { ok: true, status: 200, body: { images: [SAMPLE_PNG_B64] } };
            },
        });
        coordinator.runOnce();
        await coordinator.waitForIdle();

        expect(promptCalls).toBe(1);
        const completed = repository.images.get(failed.id);
        expect(completed).toMatchObject({ status: 'succeeded', request: { source: 'native' }, output: { applied: true, model: 'sdxl-base' } });
        const visual = repository.getStoredComponent('campaign', chat.chatId, 'visual').value;
        const subjectId = completed.request.target.subjectId;
        expect(visual.visualReferences[subjectId]).toBe(completed.output.reference);
        expect(entryId).toBeTruthy();
    });

    test('aborting an in-flight native A1111 job cancels promptly and interrupts the local server', async () => {
        const configPath = path.join(directories.root, 'config-abort.yaml');
        fs.writeFileSync(configPath, 'allowKeysExposure: false\n', 'utf8');
        setConfigFilePath(configPath);

        let interruptCalled = false;
        let releaseTxt2Img;
        const txt2ImgStarted = new Promise(resolve => { releaseTxt2Img = resolve; });
        let pendingRes = null;
        const serverUrl = await startMockServer((req, res) => {
            if (req.url === '/sdapi/v1/options') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({}));
                return;
            }
            if (req.url === '/sdapi/v1/txt2img') {
                pendingRes = res;
                releaseTxt2Img();
                return;
            }
            if (req.url === '/sdapi/v1/interrupt') {
                interruptCalled = true;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({}));
                if (pendingRes && !pendingRes.writableEnded) {
                    pendingRes.writeHead(200, { 'content-type': 'application/json' });
                    pendingRes.end(JSON.stringify({ images: [] }));
                }
                return;
            }
            res.writeHead(404);
            res.end();
        });

        saveNativeSettings({ extension_settings: { sd: { source: 'auto', auto_url: serverUrl } } });
        const controller = new AbortController();
        const runPromise = generateNativeExtensionImage({
            repository, directories, prompt: 'stormy sea', signal: controller.signal,
        });
        await txt2ImgStarted;
        controller.abort();
        await expect(runPromise).rejects.toMatchObject({ code: 'IMAGE_ABORTED' });
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(interruptCalled).toBe(true);
    });

    test('supports native Pollinations direct path and remaining cloud/local backends', async () => {
        // Direct Pollinations path through native settings
        saveNativeSettings({
            extension_settings: {
                sd: { source: 'pollinations', model: 'flux', width: 768, height: 512, pollinations_enhance: true, seed: 7 },
            },
        });
        let seenUrl = '';
        const pollImg = await generateNativeExtensionImage({
            repository, directories, prompt: 'forest shrine', readSecret: () => 'poll-key',
            fetchImpl: async (url) => {
                seenUrl = String(url);
                return new Response(SAMPLE_PNG, { headers: { 'content-type': 'image/png' } });
            },
        });
        expect(seenUrl).toContain('gen.pollinations.ai/image/');
        expect(seenUrl).toContain('enhance=true');
        expect(seenUrl).toContain('width=768');
        expect(seenUrl).toContain('seed=7');
        expect(pollImg.contentType).toBe('image/png');

        // Remaining backends via mocked invokeEndpoint
        const cases = [
            { sd: { source: 'vlad', vlad_url: 'http://127.0.0.1:7860', adetailer_face: true }, expectedPath: '/generate', body: { images: [SAMPLE_PNG_B64] } },
            { sd: { source: 'sdcpp', sdcpp_url: 'http://127.0.0.1:1234', model: 'sd3' }, expectedPath: '/sdcpp/generate', body: { images: [SAMPLE_PNG_B64] } },
            { sd: { source: 'drawthings', drawthings_url: 'http://127.0.0.1:7860' }, expectedPath: '/drawthings/generate', body: { images: [SAMPLE_PNG_B64] } },
            { sd: { source: 'togetherai', model: 'flux-schnell' }, expectedPath: '/together/generate', body: { format: 'jpg', data: SAMPLE_JPEG_B64 } },
            { sd: { source: 'stability', model: 'stable-image-core' }, expectedPath: '/stability/generate', body: SAMPLE_PNG_B64 },
            { sd: { source: 'huggingface', huggingface_model_id: 'org/model' }, expectedPath: '/huggingface/generate', body: { image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'chutes', model: 'chute-1' }, expectedPath: '/chutes/generate', body: { image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'nanogpt', model: 'nano-1' }, expectedPath: '/nanogpt/generate', body: { image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'bfl', model: 'flux-pro' }, expectedPath: '/bfl/generate', body: { image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'falai', model: 'fal-flux' }, expectedPath: '/falai/generate', body: { image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'xai', model: 'grok-imagine-image', width: 1600, height: 900 }, expectedPath: '/xai/generate', body: { format: 'jpg', image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'aimlapi', model: 'flux/schnell' }, expectedPath: '/aimlapi/generate-image', body: { format: 'png', data: SAMPLE_PNG_B64 } },
            { sd: { source: 'zai', model: 'cogview-3-plus', width: 1024, height: 1024 }, expectedPath: '/zai/generate', body: { format: 'png', image: SAMPLE_PNG_B64 } },
            { sd: { source: 'workersai', model: '@cf/flux' }, oai: { workers_ai_account_id: 'acc-1' }, expectedPath: '/workersai/generate', body: { format: 'png', image: SAMPLE_PNG_B64 } },
            { sd: { source: 'google', model: 'imagen-3.0-generate-002' }, expectedPath: '/generate-image', body: { image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'openrouter', model: 'google/gemini-image' }, expectedPath: '/image/generate', body: { image: SAMPLE_JPEG_B64 } },
            { sd: { source: 'horde', model: 'Deliberate' }, expectedPath: '/generate-image', body: SAMPLE_PNG_B64 },
        ];
        for (const item of cases) {
            saveNativeSettings({ extension_settings: { sd: item.sd }, oai_settings: item.oai || {} });
            let seenPath = '';
            const img = await generateNativeExtensionImage({
                repository, directories, prompt: 'arcane tower', readSecret: () => 'test-secret',
                invokeEndpoint: async ({ path: routePath }) => {
                    seenPath = routePath;
                    return { ok: true, status: 200, body: item.body };
                },
            });
            expect(seenPath).toBe(item.expectedPath);
            expect(img.content.length).toBeGreaterThan(0);
        }

        // ElectronHub (sizes + generate)
        saveNativeSettings({ extension_settings: { sd: { source: 'electronhub', model: 'eh-model', width: 1024, height: 1024 } } });
        const ehPaths = [];
        const ehImg = await generateNativeExtensionImage({
            repository, directories, prompt: 'crystal spire', readSecret: () => 'eh-key',
            invokeEndpoint: async ({ path: routePath }) => {
                ehPaths.push(routePath);
                if (routePath === '/electronhub/sizes') return { ok: true, status: 200, body: { sizes: ['512x512', '1024x1024'] } };
                return { ok: true, status: 200, body: { image: SAMPLE_JPEG_B64 } };
            },
        });
        expect(ehPaths).toEqual(['/electronhub/sizes', '/electronhub/generate']);
        expect(ehImg.contentType).toBe('image/jpeg');
    });

    test('unresolved Turn-1 scene locations work for manual subject resolution and immediate Real-Time Mode trigger', async () => {
        saveNativeSettings({
            main_api: 'openai',
            oai_settings: { chat_completion_source: 'openrouter', openrouter_model: 'native/art' },
            extension_settings: { sd: { source: 'openrouter', model: 'black-forest-labs/flux-3-image-klein' } },
        });
        configureGlobal({
            enabled: true, enablePortraits: true, locationImages: true,
            portraitAutoGenerateSceneView: true, portraitConnectionSource: 'default',
            portraitGeneratorSource: 'native',
        });

        // Commit a Turn-1 narrator reply with a raw (Location: ...) and ZERO lorebook LOC entries
        const loc = 'Corver City, Lower Fenn, White Investigations Office';
        chat = chats.createChat({
            kind: 'character', ownerKey: 'narrator', name: 'Turn1Scene', mutationId: 'turn-1-scene',
            messages: [
                { is_user: true, name: 'Leo White', mes: 'I check the desk.' },
                { is_user: false, name: 'Narrator', mes: `Rain taps the frosted office glass.\n(Location: ${loc})` },
            ],
        });

        // Forged location not in chat/memo/lore must still fail closed
        expect(() => chats.resolveVisualSubject({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: { kind: 'location', label: 'Forged Uncommitted Place' }, mutationId: 'forged-loc',
        })).toThrow(expect.objectContaining({ code: 'VISUAL_SUBJECT_UNAVAILABLE' }));

        // Committed scene location resolves as a first-class 'scene' subject
        const resolved = chats.resolveVisualSubject({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            selector: { kind: 'location', label: loc }, mutationId: 'resolve-scene-loc',
        });
        expect(resolved.subject).toMatchObject({ kind: 'scene', category: 'LOC', label: loc, field: 'customLocationImages' });

        // Immediate Real-Time Visualization Mode trigger queues and generates scene art via native OpenRouter
        const triggered = repository.images.queueCurrentScene({
            chatId: chat.chatId, expectedChatRevision: chat.revision, mutationId: 'trigger-rt-scene',
        });
        expect(triggered).toMatchObject({ queued: true, status: 'queued' });

        // Duplicate trigger while pending is a clean no-op
        expect(repository.images.queueCurrentScene({
            chatId: chat.chatId, expectedChatRevision: chat.revision, mutationId: 'trigger-rt-scene-dup',
        })).toEqual({ queued: false, reason: 'not_needed' });

        let promptSeen = '';
        const coordinator = new GenerationCoordinator(repository, {
            chats,
            directories,
            readSecret: () => 'or-key',
            provider: {
                async *dispatch(req) {
                    promptSeen = req.messages[1].content;
                    yield { type: 'delta', text: 'Noir detective office with rain-streaked frosted glass.' };
                    yield { type: 'done' };
                },
            },
            invokeNativeEndpoint: async ({ routerKey, path: routePath, body }) => {
                expect({ routerKey, routePath }).toEqual({ routerKey: 'openrouter', routePath: '/image/generate' });
                expect(body.aspect_ratio).toBe('16:9');
                return { ok: true, status: 200, body: { image: SAMPLE_JPEG_B64 } };
            },
        });
        coordinator.runOnce();
        await coordinator.waitForIdle();

        expect(promptSeen).toContain(loc);
        expect(promptSeen).toContain('Rain taps the frosted office glass.');
        const completed = repository.images.get(triggered.jobId);
        expect(completed).toMatchObject({ status: 'succeeded', output: { applied: true } });

        // Projected visual component exposes customLocationImages[loc] for Visuals/Map rendering
        const visualView = repository.getComponent('campaign', chat.chatId, 'visual').value;
        expect(visualView.customLocationImages[loc]).toBe(completed.output.reference);

        // Triggering again after an image already exists is a no-op
        expect(repository.images.queueCurrentScene({
            chatId: chat.chatId, expectedChatRevision: chat.revision, mutationId: 'trigger-rt-scene-after',
        })).toEqual({ queued: false, reason: 'not_needed' });
    });

    test('ensureMultihogSchema migrates legacy multihog_visual_subjects table to accept scene source_kind', async () => {
        const { DatabaseSync } = await import('node:sqlite');
        const { ensureMultihogSchema } = await import('../src/multihog/schema.js');
        const db = new DatabaseSync(':memory:');
        db.exec(`
            PRAGMA foreign_keys = ON;
            CREATE TABLE chats (id TEXT PRIMARY KEY);
            INSERT INTO chats(id) VALUES ('c1');
            CREATE TABLE multihog_visual_subjects (
                id TEXT PRIMARY KEY,
                chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
                source_kind TEXT NOT NULL CHECK (source_kind IN ('player', 'lore', 'memo')),
                source_key TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(chat_id, source_kind, source_key)
            ) STRICT;
            INSERT INTO multihog_visual_subjects VALUES ('u1', 'c1', 'player', 'player', 1);
        `);
        ensureMultihogSchema(db);
        db.prepare('INSERT INTO multihog_visual_subjects VALUES (?, ?, ?, ?, ?)').run('u2', 'c1', 'scene', 'Corver City', 2);
        const rows = db.prepare('SELECT id, source_kind, source_key FROM multihog_visual_subjects ORDER BY id').all();
        expect(rows).toEqual([
            { id: 'u1', source_kind: 'player', source_key: 'player' },
            { id: 'u2', source_kind: 'scene', source_key: 'Corver City' },
        ]);
        db.close();
    });
});
