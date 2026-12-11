import { Readable } from 'node:stream';
import fs from 'node:fs';
import { resolvePromptMedia } from '../src/multihog/prompt-attachments.js';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { write as writeCharacterCard } from '../src/character-card-parser.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { MultihogStateError } from '../src/multihog/errors.js';
import { executeNarratorJob } from '../src/multihog/narrator-executor.js';
import {
    composeNarratorMessages,
    createProviderDispatcher,
    extractCompletionText,
    logNarratorToolResult,
    redactSecrets,
} from '../src/multihog/provider-dispatch.js';
import { MultihogRepository } from '../src/multihog/repository.js';

const SECRET = 'sk-test-secret-value';

function scriptedProvider(eventsOrFactory, capture = {}) {
    let round = 0;
    return {
        async *dispatch(request) {
            capture.last = request;
            capture.requests = capture.requests || [];
            capture.requests.push(request);
            const events = typeof eventsOrFactory === 'function' ? eventsOrFactory(request, round++) : eventsOrFactory;
            for (const event of events) yield event;
        },
    };
}

function sseResponse(payloads) {
    const body = `${payloads.map(payload => `data: ${JSON.stringify(payload)}\n\n`).join('')}data: [DONE]\n\n`;
    return { ok: true, status: 200, body: Readable.from([body]), text: async () => '' };
}

describe('server-owned Narrator execution', () => {
    let directories;
    let app;
    let chats;
    let lore;
    let multihog;
    let chat;

    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        multihog = new MultihogRepository(directories.root);
    }

    function close() {
        multihog?.close(); multihog = null;
        chats?.close(); chats = null;
        lore?.close(); lore = null;
        app?.close(); app = null;
    }

    function queue(overrides = {}) {
        const profile = overrides.profile === null ? null : multihog.saveGenerationProfile({
            name: 'Narrator', provider: overrides.profileProvider || 'openrouter', config: { model: 'test/model', ...overrides.profileConfig },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: overrides.profileRevision ?? 0,
            mutationId: overrides.profileMutationId || 'create-profile',
        });
        return chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: overrides.mutationId || 'queue-narrator',
            userMessage: { name: 'Player', is_user: true, mes: overrides.mes || 'Enter the mine.' },
            profileId: profile?.id, ...overrides.queue,
        });
    }

    function coordinator(provider, extras = {}) {
        return new GenerationCoordinator(multihog, {
            chats, lore, provider, directories, readSecret, tools: extras.tools, testHooks: extras.testHooks,
        });
    }

    function readSecret(_directories, key) {
        return key === 'api_key_openrouter' ? SECRET : '';
    }

    function serializedAuthority() {
        return JSON.stringify({
            run: multihog.getGenerationRun(queuedRunId),
            events: multihog.listEvents({ chatId: chat.chatId }),
            chat: chats.getChat(chat.chatId),
        });
    }

    let queuedRunId;

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-narrator-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Campaign',
            messages: [], mutationId: 'create-chat' });
    });

    afterEach(() => {
        close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test.each([false, true])('dispatches all six legacy prompts with preset text overrides enabled: %s', async customText => {
        const characters = path.join(directories.root, 'characters');
        fs.mkdirSync(characters);
        const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
        fs.writeFileSync(path.join(characters, 'sera.png'), writeCharacterCard(png, JSON.stringify({
            data: {
                name: 'Sera', description: 'Keeper of the gate.', personality: 'Patient.',
                scenario: 'Original card scenario.', mes_example: '<START>\n{{char}}: Original card example.',
            },
        })));
        chat = chats.createChat({
            kind: 'character', ownerKey: 'sera', name: 'Legacy preset', messages: [],
            metadata: { persona: 'traveler.png', scenario: 'The last train is due.', mes_example: '<START>\n{{user}}: Is it late?\n{{char}}: It is early.' },
            mutationId: 'legacy-preset-chat',
        });
        const order = ['main', 'personaDescription', 'charDescription', 'charPersonality', 'scenario',
            'enhanceDefinitions', 'dialogueExamples', 'chatHistory'].map(identifier => ({ identifier, enabled: true }));
        const overrides = {
            personaDescription: 'Traveler wears a blue coat.',
            charDescription: 'Sera runs the station.',
            charPersonality: 'Impatient.',
            scenario: 'The service has ended.',
            dialogueExamples: '<START>\n{{user}}: What now?\n{{char}}: Wait until morning.',
        };
        const presetPrompts = [{ identifier: 'enhanceDefinitions', role: 'system', content: 'Keep {{char}} consistent.' }];
        if (customText) {
            presetPrompts.push(...Object.entries(overrides).map(([identifier, content]) => ({ identifier, role: 'system', marker: true, content })));
        }
        app.commitDocument({ type: 'native-settings', key: 'current', expectedRevision: 0, mutationId: 'legacy-native-settings', value: {
            power_user: {
                personas: { 'traveler.png': 'Traveler' },
                persona_descriptions: { 'traveler.png': { description: 'The traveler carries a lantern.', position: 0 } },
            },
            oai_settings: {
                prompt_order: [{ character_id: 100000, order }],
                prompts: presetPrompts,
                personality_format: 'Demeanor: {{personality}}',
                scenario_format: 'Scene: {{scenario}}',
                new_example_chat_prompt: 'Example dialogue',
            },
        } });
        const queued = queue({ profileConfig: { stream: false } });
        const requests = [];
        await coordinator(createProviderDispatcher({ fetchImpl: async (_url, init) => {
            requests.push(JSON.parse(init.body));
            return Response.json({ choices: [{ message: { content: 'Narrated.' }, finish_reason: 'stop' }] });
        } })).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.assistantMessage.payload.mes).toBe('Narrated.');
        expect(requests[0].messages.slice(1, 9)).toEqual([
            { role: 'system', content: customText ? overrides.personaDescription : 'The traveler carries a lantern.' },
            { role: 'system', content: customText ? overrides.charDescription : 'Keeper of the gate.' },
            { role: 'system', content: `Demeanor: ${customText ? overrides.charPersonality : 'Patient.'}` },
            { role: 'system', content: `Scene: ${customText ? overrides.scenario : 'The last train is due.'}` },
            { role: 'system', content: 'Keep Sera consistent.' },
            { role: 'system', content: 'Example dialogue' },
            { role: 'system', name: 'example_user', content: customText ? 'What now?' : 'Is it late?' },
            { role: 'system', name: 'example_assistant', content: customText ? 'Wait until morning.' : 'It is early.' },
        ]);
    });

    test('freezes authorized text uploads into an attachment-only Narrator turn', async () => {
        const files = path.join(directories.root, 'user', 'files');
        fs.mkdirSync(files, { recursive: true });
        fs.writeFileSync(path.join(files, 'notes.txt'), 'The gate opens at dawn.');
        fs.writeFileSync(path.join(directories.root, 'private.txt'), 'outside the upload directory');
        const queued = queue({ queue: { userMessage: { is_user: true, mes: '', extra: { files: [
            { name: 'Notes', url: '/user/files/notes.txt' },
            { name: 'Forbidden', url: '/user/files/../../private.txt' },
        ] } } } });
        const provider = { async *dispatch({ purpose, messages }) {
            if (purpose === 'narrator') {
                expect(messages.at(-1).content).toContain('[Attachment: Notes]\nThe gate opens at dawn.\n[/Attachment]');
                expect(JSON.stringify(messages)).not.toContain('outside the upload directory');
                fs.unlinkSync(path.join(files, 'notes.txt'));
            }
            yield { type: 'delta', text: 'Narrated.' };
        } };
        await coordinator(provider).waitForIdle();
        close();
        open();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.assistantMessage.payload.mes).toBe('Narrated.');
        expect(composeNarratorMessages(run.promptSnapshot).at(-1).content).toContain('The gate opens at dawn.');
    });

    test('dispatches frozen media references as provider parts and records only their footprint', async () => {
        const images = path.join(directories.root, 'user', 'images', 'Game Master');
        fs.mkdirSync(images, { recursive: true });
        const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=', 'base64');
        fs.writeFileSync(path.join(images, 'map.png'), image);
        const audio = Buffer.from('RIFF\x04\x00\x00\x00WAVE', 'latin1');
        const video = Buffer.from('\x00\x00\x00\x10ftypisom', 'latin1');
        fs.writeFileSync(path.join(images, 'notes.wav'), audio);
        fs.writeFileSync(path.join(images, 'scene.mp4'), video);
        const url = '/user/images/Game Master/map.png';
        const queued = queue({ profileConfig: { stream: false, inlineImages: true, inlineAudio: true, inlineVideo: true }, queue: {
            userMessage: { is_user: true, mes: '', extra: { media: [{ type: 'image', url },
                { type: 'audio', url: '/user/images/Game Master/notes.wav' },
                { type: 'video', url: '/user/images/Game Master/scene.mp4' },
                { type: 'image', url: 'https://example.test/remote.png' }] } },
        } });
        const requests = [];
        const provider = createProviderDispatcher({ fetchImpl: async (_url, init) => {
            requests.push(JSON.parse(init.body));
            return Response.json({ choices: [{ message: { content: 'A map.' }, finish_reason: 'stop' }] });
        } });
        await coordinator(provider).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(requests[0].messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
            .filter(part => part.type !== 'text')).toEqual([
            { type: 'image_url', image_url: { url: 'data:image/png;base64,' + image.toString('base64') } },
            { type: 'input_audio', input_audio: { format: 'wav', data: audio.toString('base64') } },
            { type: 'video_url', video_url: { url: 'data:video/mp4;base64,' + video.toString('base64') } },
        ]);
        const references = run.promptSnapshot.chat.messages.at(-1).promptMedia;
        expect(references[0]).toEqual({ type: 'image', url, checksum: expect.any(String) });
        expect(run.providerAccounting.find(row => row.footprint.media.image)?.footprint.media)
            .toMatchObject({ image: 1, audio: 1, video: 1 });
        expect(JSON.stringify(run)).not.toContain(image.toString('base64'));
        fs.appendFileSync(path.join(images, 'map.png'), 'changed');
        expect(() => resolvePromptMedia(directories.root, references))
            .toThrow(expect.objectContaining({ code: 'PROMPT_MEDIA_CHANGED' }));
    });

    test.each([
        ['gpt-4.1-mini', false, ['image_url']],
        ['o3-mini', true, []],
    ])('uses the saved %s model capabilities even with an older inline image flag of %s', async (model, inlineImages, mediaTypes) => {
        const images = path.join(directories.root, 'user', 'images');
        fs.mkdirSync(images, { recursive: true });
        fs.writeFileSync(path.join(images, 'map.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
        fs.writeFileSync(path.join(images, 'notes.wav'), Buffer.from('RIFF\x04\x00\x00\x00WAVE', 'latin1'));
        const queued = queue({ profileProvider: 'openai', profileConfig: { model, stream: false, inlineImages }, queue: {
            userMessage: { is_user: true, mes: 'Read my notes.', extra: { media: [
                { type: 'image', url: '/user/images/map.png' },
                { type: 'audio', url: '/user/images/notes.wav' },
            ] } },
        } });
        const requests = [];
        await coordinator(createProviderDispatcher({ fetchImpl: async (_url, init) => {
            requests.push(JSON.parse(init.body));
            return Response.json({ choices: [{ message: { content: 'I read your notes.' }, finish_reason: 'stop' }] });
        } })).waitForIdle();
        const reply = multihog.getGenerationRun(queued.runId);
        expect(reply.assistantMessage.payload.mes).toBe('I read your notes.');
        expect(requests[0].messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
            .filter(part => part.type !== 'text').map(part => part.type)).toEqual(mediaTypes);
    });

    test('coordinator records each actual Narrator provider request and its usage under the owning job', async () => {
        const queued = queue({ profileConfig: { stream: false } });
        const provider = createProviderDispatcher({ fetchImpl: async () => Response.json({ choices: [
            { message: { content: 'The market opens.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } }) });
        await coordinator(provider).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.assistantMessage.payload.mes).toBe('The market opens.');
        const narratorId = run.jobs.find(job => job.kind === 'narrator').id;
        const narratorRequests = run.providerAccounting.filter(row => row.jobId === narratorId);
        expect(narratorRequests).toHaveLength(1);
        expect(narratorRequests[0]).toMatchObject({ jobId: narratorId,
            status: 'completed', usageStatus: 'reported', usage: { totalTokens: 24 }, footprint: { messageCount: expect.any(Number) } });
        expect(run.providerAccounting.every(row => run.jobs.some(job => job.id === row.jobId))).toBe(true);
        expect(JSON.stringify(run.providerAccounting)).not.toContain(SECRET);
    });

    test('composes snapshot-backed messages and redacts resolved secrets', () => {
        const messages = composeNarratorMessages({
            profile: { config: { systemPrompt: 'Stay in character.' } },
            components: { tracker: { value: { currentMemo: '[TIME] Dawn [/TIME]' } } },
            lore: { activeEntries: [{ label: 'Mine', content: 'A dark shaft.' }] },
            chat: { messages: [{ payload: { is_user: true, mes: 'Look around.' } }] },
        });
        expect(messages[0]).toEqual({ role: 'system', content: 'Stay in character.' });
        expect(messages.at(-1).role).toBe('user');
        expect(messages.at(-1).content).toContain('[TIME] Dawn [/TIME]');
        expect(messages.at(-1).content).toContain('Mine\nA dark shaft.');
        expect(messages.at(-1).content).toContain('### CURRENT USER INPUT\nLook around.');
        expect(redactSecrets(`Bearer ${SECRET}`, { apiKey: SECRET })).toBe('Bearer [redacted]');
    });

    test('the coordinator streams through durable drafts before events and finalizes one variant', async () => {
        const capture = {};
        const queued = queue();
        queuedRunId = queued.runId;
        const seen = [];
        const worker = coordinator(scriptedProvider([
            { type: 'delta', text: 'The ' },
            { type: 'delta', text: 'gate opens.' },
            { type: 'done', finishReason: 'stop' },
        ], capture), {
            testHooks: {
                afterCheckpoint() {
                    const run = multihog.getGenerationRun(queued.runId);
                    seen.push({
                        draft: run.draft?.payload?.mes,
                        events: multihog.listEvents({ chatId: chat.chatId })
                            .filter(event => event.type === 'generation:streaming').length,
                    });
                },
            },
        });
        await worker.waitForIdle();
        expect(capture.last.secrets.apiKey).toBe(SECRET);
        expect(capture.requests[0].messages.find(message => message.role === 'user')?.content)
            .toEqual(expect.stringContaining('<CYOA_mode>'));
        expect(capture.requests[0].messages.find(message => message.role === 'user')?.content)
            .toEqual(expect.stringContaining('[RNG_QUEUE v7.0]'));
        expect(capture.requests[0].messages.find(message => message.role === 'user')?.content)
            .toEqual(expect.stringContaining('### CURRENT USER INPUT\nEnter the mine.'));
        expect(seen).toEqual([{ draft: 'The gate opens.', events: 0 }]);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('The gate opens.');
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator').status).toBe('succeeded');
        expect(multihog.listEvents({ chatId: chat.chatId }).some(event => event.type === 'generation:streaming')).toBe(true);
        expect(serializedAuthority()).not.toContain(SECRET);
    });

    test('an explicit group speaker is authorized and frozen before the Narrator runs', async () => {
        const characters = path.join(directories.root, 'characters');
        fs.mkdirSync(characters, { recursive: true });
        const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
        const card = path.join(characters, 'mira.png');
        fs.writeFileSync(card, writeCharacterCard(png, JSON.stringify({ data: { name: 'Mira', description: 'Ferry keeper.' } })));
        fs.writeFileSync(path.join(characters, 'ren.png'), writeCharacterCard(png, JSON.stringify({ data: { name: 'Ren' } })));
        fs.writeFileSync(path.join(directories.groups, 'party.json'), JSON.stringify({ members: ['mira.png', 'ren.png'] }));
        const group = chats.createChat({ kind: 'group', ownerKey: 'party', name: 'Party', mutationId: 'create-party' });
        const profile = multihog.saveGenerationProfile({ name: 'Group', provider: 'openrouter', config: { model: 'test/model', characterName: 'Default' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'group-profile' });
        const request = { chatId: group.chatId, expectedRevision: group.revision, loadToken: group.loadToken,
            profileId: profile.id, mode: 'reply', mutationId: 'group-speaker' };
        expect(() => chats.queueGeneration({ ...request, speakerAvatar: '../mira.png' })).toThrow();
        const queued = chats.queueGeneration({ ...request, speakerAvatar: 'mira.png', mode: 'append',
            userMessage: { name: 'Player', is_user: true, mes: 'Can we cross?' } });
        fs.writeFileSync(card, writeCharacterCard(png, JSON.stringify({ data: { name: 'Changed' } })));
        const capture = {};
        await coordinator(scriptedProvider([{ type: 'delta', text: 'Welcome aboard.' }], capture)).waitForIdle();
        expect(capture.requests[0].messages[0].content).toContain('Ferry keeper.');
        expect(chats.getChat(group.chatId).messages.at(-1)).toMatchObject({ name: 'Mira', original_avatar: 'mira.png' });
        expect(multihog.getGenerationRun(queued.runId).selectedVariantId).toBeTruthy();
        const head = chats.getChat(group.chatId);
        chats.queueGeneration({ ...request, expectedRevision: head.revision, loadToken: head.loadToken,
            targetMessageId: head.messages.at(-1).message_id, speakerAvatar: 'ren.png', mutationId: 'group-second-speaker' });
        await coordinator(scriptedProvider([{ type: 'delta', text: 'I will untie the ferry.' }])).waitForIdle();
        expect(chats.getChat(group.chatId).messages.map(message => message.name)).toEqual(['Player', 'Mira', 'Ren']);
        for (const mode of ['continue', 'swipe']) {
            const current = chats.getChat(group.chatId);
            const target = current.messages.at(-1);
            chats.queueGeneration({ ...request, expectedRevision: current.revision, loadToken: current.loadToken,
                targetMessageId: target.message_id, mode, mutationId: 'group-variant-' + mode });
            await coordinator(scriptedProvider([{ type: 'delta', text: 'The ferry is ready.' }])).waitForIdle();
            const messages = chats.getChat(group.chatId).messages;
            expect(messages).toHaveLength(3);
            expect(messages.at(-1)).toMatchObject({ message_id: target.message_id, name: 'Ren', original_avatar: 'ren.png' });
        }
        const tail = chats.getChat(group.chatId).messages.at(-1);
        expect(chats.listMessageVariants({ chatId: group.chatId, messageId: tail.message_id }).variants).toHaveLength(3);
    });

    test('uses the configured narrator name from the queued draft through the committed reply', async () => {
        const characters = path.join(directories.root, 'characters');
        fs.mkdirSync(characters);
        const png = Buffer.from(
            '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
        const cardPath = path.join(characters, 'sera.png');
        fs.writeFileSync(cardPath, writeCharacterCard(png, JSON.stringify({ data: { name: 'Frozen Game Master' } })));
        const before = Date.now();
        const queued = queue({ profileConfig: { characterName: 'Old Profile Name' } });
        queuedRunId = queued.runId;
        const expectDraftName = () => {
            const draft = chats.getChat(chat.chatId).drafts.find(item => item.draftId === queued.draftId);
            expect(draft?.payload.name).toBe('Frozen Game Master');
        };
        expectDraftName();
        const user = chats.getChat(chat.chatId).messages[0];
        expect(user.send_date).toBeGreaterThanOrEqual(before);
        expect(user.send_date).toBe(multihog.getGenerationRun(queued.runId).createdAt);
        await coordinator(scriptedProvider(() => {
            // A later card edit cannot rename output from an already frozen run.
            fs.writeFileSync(cardPath, writeCharacterCard(png, JSON.stringify({ data: { name: 'Changed Game Master' } })));
            return [{ type: 'delta', text: 'The market opens.' }, { type: 'done' }];
        }), { testHooks: { afterCheckpoint: expectDraftName } }).waitForIdle();
        const messages = chats.getChat(chat.chatId).messages;
        const assistant = messages.at(-1);
        expect(assistant).toMatchObject({ name: 'Frozen Game Master', is_user: false, is_system: false,
            send_date: user.send_date });
        expect(assistant.gen_started).toBeGreaterThanOrEqual(user.send_date);
        expect(assistant.gen_finished).toBeGreaterThanOrEqual(assistant.gen_started);
        close(); open();
        expect(chats.getChat(chat.chatId).messages).toEqual(messages);
    });

    test('profile speaker overrides and supplied user timestamps remain authoritative on idempotent retries', async () => {
        const userMessage = { name: 'Player', is_user: true, mes: 'Wait.', send_date: 123, extensionField: 'kept' };
        const queued = queue({ profileConfig: { characterName: 'Profile Referee' }, queue: { userMessage } });
        queuedRunId = queued.runId;
        const run = multihog.getGenerationRun(queued.runId);
        expect(chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'queue-narrator', userMessage, profileId: run.profile.id }))
            .toMatchObject({ runId: queued.runId });
        expect(chats.getChat(chat.chatId).messages[0]).toMatchObject(userMessage);
        await coordinator(scriptedProvider([{ type: 'delta', text: 'Waiting.' }, { type: 'done' }])).waitForIdle();
        expect(chats.getChat(chat.chatId).messages.at(-1)).toMatchObject({ name: 'Profile Referee',
            send_date: run.createdAt });
    });

    test.each([['continue', undefined], ['continue', 'The door is'], ['continue', 'The door is\n  '], ['reply', undefined]])('%s targets a committed tail with prefix %s', async (mode, continuationPrefix) => {
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'seed-target', operations: [
                { type: 'message.append', payload: { name: 'Player', is_user: true, mes: 'Open the gate.' } },
                ...(mode === 'continue' ? [{ type: 'message.append', payload: { name: 'Narrator', mes: 'The gate is',
                    unknown: { retained: true }, extra: { custom: 'keep' } } }] : []),
            ] });
        const before = chats.getChat(chat.chatId).messages;
        const target = before.at(-1);
        const profile = multihog.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'target-profile' });
        const request = { chatId: chat.chatId, expectedRevision: seeded.revision, loadToken: seeded.loadToken,
            mutationId: 'target-queue', mode, targetMessageId: target.message_id, profileId: profile.id, instruction: 'Keep the reply brief.', continuationPrefix, skipWIAN: true };
        const queued = chats.queueGeneration(request);
        expect(chats.queueGeneration(request).runId).toBe(queued.runId);
        expect(() => chats.queueGeneration({ ...request, instruction: 'Different instruction.' })).toThrow();
        expect(() => chats.queueGeneration({ ...request, skipWIAN: false })).toThrow();
        expect(chats.getChat(chat.chatId).messages).toEqual(before);
        const capture = {};
        await coordinator(scriptedProvider([{ type: 'delta', text: ' open.' }], capture)).waitForIdle();
        expect(capture.requests[0].messages.at(-1)).toEqual({ role: 'user', content: 'Keep the reply brief.' });
        const after = chats.getChat(chat.chatId).messages;
        expect(after.filter(message => message.is_user)).toHaveLength(1);
        expect(after).toHaveLength(mode === 'continue' ? before.length : before.length + 1);
        const prefix = continuationPrefix ?? 'The gate is';
        expect(after.at(-1).mes).toBe(mode === 'continue' ? prefix + ' open.' : ' open.');
        expect(multihog.getGenerationRun(queued.runId).selectedVariantId).toBeTruthy();
        expect(multihog.getGenerationRun(queued.runId).promptSnapshot.skipWIAN).toBe(true);
        if (mode === 'continue') {
            expect(after.at(-1)).toMatchObject({ message_id: target.message_id, swipe_id: 1,
                swipes: ['The gate is', prefix + ' open.'], unknown: { retained: true }, extra: { custom: 'keep' } });
            expect(capture.requests[0].messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: prefix }));
            expect(capture.requests[0].messages.at(-2)).toEqual({ role: 'user',
                content: expect.stringContaining('Output only the new continuation') });
        }
    });

    test('an aborted continuation preserves the selected variant and rejects missing targets', () => {
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'seed-continue-abort', operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'Keep me.' } }] });
        const before = chats.getChat(chat.chatId).messages;
        const request = { chatId: chat.chatId, expectedRevision: seeded.revision, loadToken: seeded.loadToken,
            mutationId: 'continue-abort', mode: 'continue', targetMessageId: before[0].message_id };
        expect(() => chats.queueGeneration({ ...request, mode: 'reply', targetMessageId: crypto.randomUUID(), mutationId: 'bad-reply' }))
            .toThrow(expect.objectContaining({ code: 'INVALID_GENERATION_TARGET' }));
        const queued = chats.queueGeneration(request);
        multihog.abortGeneration(queued.runId);
        expect(chats.getChat(chat.chatId).messages).toEqual(before);
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
    });

    test.each([false, true])('explicit empty send after assistant=%s creates no synthetic user row', async hasAssistant => {
        const instruction = 'Begin the adventure.';
        const context = 'The village bell rings only when the tide turns.';
        const identity = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'seed-empty-send', operations: [
                ...(hasAssistant
                    ? [{ type: 'message.append', payload: { name: 'Narrator', mes: 'A quiet square.' } }]
                    : [{ type: 'metadata.patch', patch: { multihogScenario: { title: 'The bell', context } } }]),
            ] });
        const before = chats.getChat(chat.chatId).messages;
        const profile = multihog.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'empty-send-profile' });
        const request = { chatId: chat.chatId, expectedRevision: identity.revision, loadToken: identity.loadToken,
            mutationId: 'empty-send', mode: 'reply', targetMessageId: before.at(-1)?.message_id ?? null, profileId: profile.id,
            ...(hasAssistant ? {} : { instruction }) };
        if (hasAssistant) expect(() => chats.queueGeneration({ ...request, mutationId: 'wrong-empty', targetMessageId: null }))
            .toThrow(expect.objectContaining({ code: 'INVALID_GENERATION_TARGET' }));
        const queued = chats.queueGeneration(request);
        const capture = {};
        await coordinator(scriptedProvider([{ type: 'delta', text: 'The bell rings.' }], capture)).waitForIdle();
        const after = chats.getChat(chat.chatId).messages;
        expect(after).toHaveLength(before.length + 1);
        expect(after.filter(message => message.is_user)).toHaveLength(0);
        expect(after.slice(0, before.length)).toEqual(before);
        expect(after.at(-1).mes).toBe('The bell rings.');
        expect(capture.requests[0].messages.at(-1).role).toBe('user');
        if (!hasAssistant) {
            expect(capture.requests[0].messages[0].content).toContain(context);
            expect(capture.requests[0].messages.at(-1).content).toBe(instruction);
            expect(capture.requests[0].messages.some(message => message.role === 'assistant')).toBe(false);
        }
        expect(multihog.getGenerationRun(queued.runId).selectedVariantId).toBeTruthy();
    });

    test('an empty continuation response cannot acknowledge the original text as a new reply', async () => {
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'seed-empty-continue', operations: [{ type: 'message.append', payload: { name: 'Narrator', mes: 'Keep me.' } }] });
        const before = chats.getChat(chat.chatId).messages;
        const profile = multihog.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'empty-continue-profile' });
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: seeded.revision, loadToken: seeded.loadToken,
            mutationId: 'empty-continue', mode: 'continue', targetMessageId: before[0].message_id, profileId: profile.id });
        await coordinator(scriptedProvider([])).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.jobs.find(job => job.kind === 'narrator')).toMatchObject({ status: 'waiting_retry',
            error: expect.objectContaining({ code: 'NARRATOR_EMPTY_RESPONSE' }) });
        expect(run.selectedVariantId).toBeFalsy();
        expect(chats.getChat(chat.chatId).messages).toEqual(before);
    });

    test('a swipe run keeps the committed reply until its draft is finalized as a new variant', async () => {
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'seed-swipe-context', operations: [
                { type: 'message.append', payload: { name: 'Player', is_user: true, mes: 'Enter the mine.' } },
                { type: 'message.append', payload: { name: 'Narrator', is_user: false, mes: 'The gate is closed.',
                    swipe_id: 0, swipes: ['The gate is closed.'], swipe_info: [{ extra: {} }] } },
            ] });
        const original = chats.getChat(chat.chatId).messages.at(-1);
        const originalVariant = chats.listMessageVariants({ chatId: chat.chatId, messageId: original.message_id }).selectedVariantId;
        const tracker = multihog.getComponent('campaign', chat.chatId, 'tracker');
        multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker',
            expectedRevision: tracker.revision, mutationId: 'original-swipe-tracker-effect', variantId: originalVariant,
            operations: [{ type: 'set', path: 'npcRelationshipValues', value: { 'NPC:1': { friendship: 3 } } }] });
        const profile = multihog.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter',
            config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0, mutationId: 'swipe-profile' });
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: seeded.revision,
            loadToken: seeded.loadToken, mutationId: 'queue-swipe', mode: 'swipe',
            targetMessageId: original.message_id, profileId: profile.id });
        expect(queued.mode).toBe('swipe');
        expect(queued.assistantMessageId).toBe(original.message_id);
        expect(chats.getChat(chat.chatId).messages.at(-1)).toEqual(original);
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.npcRelationshipValues['NPC:1'].friendship).toBe(3);
        expect(chats.getChat(chat.chatId).drafts[0].mode).toBe('swipe');
        const capture = {};
        await coordinator(scriptedProvider([{ type: 'delta', text: 'The gate opens.' }], capture)).waitForIdle();
        expect(capture.last.messages.some(message => message.content === 'The gate is closed.')).toBe(false);
        expect(capture.last.messages.some(message => message.content.includes('Enter the mine.'))).toBe(true);
        const completed = chats.getChat(chat.chatId);
        expect(completed.messages).toHaveLength(2);
        expect(completed.messages.at(-1)).toMatchObject({ message_id: original.message_id,
            mes: 'The gate opens.', swipe_id: 1, swipes: ['The gate is closed.', 'The gate opens.'] });
        const replacement = completed.messages.at(-1);
        expect(replacement.swipe_info.at(-1)).toMatchObject({ send_date: replacement.send_date,
            gen_started: replacement.gen_started, gen_finished: replacement.gen_finished });
        expect(chats.listMessageVariants({ chatId: chat.chatId, messageId: original.message_id }).variants)
            .toHaveLength(2);
        expect(multihog.getGenerationRun(queued.runId).selectedVariantId).toBeTruthy();
        expect(multihog.getComponent('campaign', chat.chatId, 'tracker').value.npcRelationshipValues?.['NPC:1']).toBeUndefined();
    });

    test('a failed or aborted swipe leaves the original assistant variant untouched', () => {
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'seed-abort-swipe', operations: [
                { type: 'message.append', payload: { name: 'Player', is_user: true, mes: 'Wait.' } },
                { type: 'message.append', payload: { name: 'Narrator', is_user: false, mes: 'Original.' } },
            ] });
        const original = chats.getChat(chat.chatId).messages.at(-1);
        expect(() => chats.queueGeneration({ chatId: chat.chatId, expectedRevision: seeded.revision,
            loadToken: seeded.loadToken, mutationId: 'bad-swipe', mode: 'swipe',
            targetMessageId: chats.getChat(chat.chatId).messages[0].message_id }))
            .toThrow(expect.objectContaining({ code: 'INVALID_SWIPE_TARGET' }));
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: seeded.revision,
            loadToken: seeded.loadToken, mutationId: 'abort-swipe', mode: 'swipe',
            targetMessageId: original.message_id });
        expect(chats.getChat(chat.chatId).messages.at(-1)).toEqual(original);
        multihog.abortGeneration(queued.runId);
        expect(chats.getChat(chat.chatId).messages.at(-1)).toEqual(original);
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
    });

    test.each(['swipe', 'continue'])('a %s checkpoint failure retries without losing or duplicating the committed reply', async mode => {
        const seeded = chats.commitChat({ chatId: chat.chatId, expectedRevision: chat.revision,
            loadToken: chat.loadToken, mutationId: 'seed-retry-swipe', operations: [
                { type: 'message.append', payload: { name: 'Player', is_user: true, mes: 'Wait.' } },
                { type: 'message.append', payload: { name: 'Narrator', is_user: false, mes: 'Original.' } },
            ] });
        const original = chats.getChat(chat.chatId).messages.at(-1);
        const profile = multihog.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter',
            config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: 0, mutationId: 'retry-swipe-profile' });
        const queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: seeded.revision,
            loadToken: seeded.loadToken, mutationId: 'queue-retry-swipe', mode,
            targetMessageId: original.message_id, profileId: profile.id });
        let failOnce = true;
        const worker = coordinator(scriptedProvider([{ type: 'delta', text: 'Replacement.' }]), {
            testHooks: { afterCheckpoint() {
                if (failOnce) { failOnce = false; throw new Error('injected swipe checkpoint fault'); }
            } },
        });
        await worker.waitForIdle();
        expect(chats.getChat(chat.chatId).messages.at(-1)).toEqual(original);
        expect(multihog.getGenerationRun(queued.runId).draft.payload.mes).toBe(mode === 'continue' ? 'Original.Replacement.' : 'Replacement.');
        const narrator = multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator');
        multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(narrator.id);
        await worker.waitForIdle();
        const messages = chats.getChat(chat.chatId).messages;
        expect(messages).toHaveLength(2);
        expect(messages.at(-1)).toMatchObject({ message_id: original.message_id, swipe_id: 1,
            swipes: ['Original.', mode === 'continue' ? 'Original.Replacement.' : 'Replacement.'] });
    });

    test('a client can delete the generated message with the published post-finalization identity', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        await coordinator(scriptedProvider([
            { type: 'delta', text: 'A removable reply.' },
            { type: 'done', finishReason: 'stop' },
        ])).waitForIdle();

        const identity = chats.getLoadIdentity(chat.chatId);
        const current = chats.getChat(chat.chatId);
        expect(identity.revision).toBe(queued.revision + 1);
        const result = chats.commitChat({
            chatId: identity.chatId,
            expectedRevision: identity.revision,
            loadToken: identity.loadToken,
            mutationId: 'delete-generated-message',
            operations: [{
                type: 'snapshot.replace',
                metadata: current.metadata,
                messages: current.messages.filter(message => message.message_id !== queued.assistantMessageId),
            }],
        });
        expect(result.revision).toBe(identity.revision + 1);
        expect(chats.getChat(chat.chatId).messages.map(message => message.message_id))
            .toEqual([queued.userMessageId]);
    });

    test('retries after an injected checkpoint fault without duplicating the assistant message', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        let faults = 0;
        const worker = coordinator(scriptedProvider([
            { type: 'delta', text: 'A committed reply.' },
            { type: 'done', finishReason: 'stop' },
        ]), {
            testHooks: {
                beforeFinalize() {
                    if (!faults++) throw new Error('injected:beforeFinalize');
                },
            },
        });
        await worker.waitForIdle();
        const narrator = multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator');
        expect(narrator.status).toBe('waiting_retry');
        expect(multihog.getGenerationRun(queued.runId).draft.payload.mes).toBe('A committed reply.');
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(narrator.id);
        await worker.waitForIdle();
        expect(chats.getChat(chat.chatId).messages.filter(message => !message.is_user)).toHaveLength(1);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('A committed reply.');
        expect(serializedAuthority()).not.toContain(SECRET);
    });

    test('redacts coordinator-level failures before persisting job errors', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        const worker = coordinator(scriptedProvider([]), {
            testHooks: {
                beforeDispatch() {
                    const error = new Error(`provider detail included ${SECRET}`);
                    error.code = `LEAK_${SECRET}`;
                    throw error;
                },
            },
        });
        await worker.waitForIdle();
        const narrator = multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator');
        expect(narrator).toMatchObject({
            status: 'waiting_retry',
            error: {
                code: 'NARRATOR_EXECUTION_FAILED',
                message: 'Generation failed unexpectedly; details withheld to protect credentials.',
            },
        });
        expect(serializedAuthority()).not.toContain(SECRET);
    });

    test('keeps actionable typed errors while redacting server-resolved credentials', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        const worker = coordinator(scriptedProvider([]), {
            testHooks: {
                beforeDispatch() {
                    throw new MultihogStateError(`Provider rejected ${SECRET}`, 'PROVIDER_DISPATCH_FAILED', 502);
                },
            },
        });
        await worker.waitForIdle();
        const narrator = multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator');
        expect(narrator).toMatchObject({
            status: 'waiting_retry',
            error: { code: 'PROVIDER_DISPATCH_FAILED', message: 'Provider rejected [redacted]' },
        });
        expect(serializedAuthority()).not.toContain(SECRET);
    });

    test('persists a draft when emit is interrupted so a reconnect can resume from the checkpoint', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        const worker = coordinator(scriptedProvider([
            { type: 'delta', text: 'Partial narration.' },
            { type: 'done', finishReason: 'stop' },
        ]), {
            testHooks: {
                afterCheckpoint() { throw new Error('injected:afterCheckpoint'); },
            },
        });
        await worker.waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.draft.payload.mes).toBe('Partial narration.');
        expect(multihog.listEvents({ chatId: chat.chatId })
            .some(event => event.type === 'generation:streaming')).toBe(false);
        expect(JSON.stringify(run)).not.toContain(SECRET);
    });

    test('executes first-party tools server-side and continues the Narrator loop', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        const capture = {};
        const worker = coordinator(scriptedProvider((_request, round) => (
            round === 0
                ? [{ type: 'tool_call', id: 'map-1', name: 'CreateAreaMap', arguments: '{"name":"Hall"}' }, { type: 'done' }]
                : [{ type: 'delta', text: 'The hall is mapped.' }, { type: 'done' }]
        ), capture), {
            tools: {
                CreateAreaMap: {
                    execute: async args => ({ created: args.name }),
                },
            },
        });
        await worker.waitForIdle();
        expect(capture.requests[1].messages.some(message => message.role === 'tool')).toBe(true);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('The hall is mapped.');
        expect(serializedAuthority()).not.toContain(SECRET);
    });

    test('pauses unknown tools for the browser and resumes with the client result', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        const capture = {};
        const worker = coordinator(scriptedProvider((_request, round) => (
            round === 0
                ? [{ type: 'tool_call', id: 'dice-1', name: 'browser_tool', arguments: '{}' }, { type: 'done' }]
                : [{ type: 'delta', text: 'Rolled a 17.' }, { type: 'done' }]
        ), capture));
        await worker.waitForIdle();
        const paused = multihog.getGenerationRun(queued.runId);
        expect(paused.status).toBe('awaiting_client_tool');
        expect(paused.jobs.find(job => job.kind === 'narrator')).toMatchObject({
            status: 'awaiting_client_tool',
            payload: { clientToolCall: { name: 'browser_tool' } },
        });
        expect(JSON.stringify(paused)).not.toContain(SECRET);
        expect(() => multihog.resumeClientTool({ runId: 'foreign-run',
            jobId: queued.narratorJobId, mutationId: 'wrong-run', toolResult: { roll: 17 },
            expectedRevision: chats.getLoadIdentity(chat.chatId).revision,
        })).toThrow(expect.objectContaining({ code: 'CLIENT_TOOL_RUN_CONFLICT' }));
        multihog.resumeClientTool({
            runId: queued.runId, jobId: queued.narratorJobId, mutationId: 'resume-dice', toolResult: { roll: 17 },
            expectedRevision: chats.getLoadIdentity(chat.chatId).revision,
        });
        await worker.waitForIdle();
        expect(capture.requests[1].messages.some(message => message.role === 'tool')).toBe(true);
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('Rolled a 17.');
    });

    test('fails closed when the provider is unconfigured', async () => {
        const queued = chats.queueGeneration({
            chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'queue-unconfigured', userMessage: { is_user: true, mes: 'Hello.' },
        });
        await coordinator(scriptedProvider([{ type: 'done', finishReason: 'stop' }])).waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator'))
            .toMatchObject({ status: 'waiting_retry', error: { code: 'PROVIDER_UNCONFIGURED' } });
    });

    test('fails closed when the provider returns no assistant text', async () => {
        const queued = queue();
        queuedRunId = queued.runId;
        await coordinator(scriptedProvider([{ type: 'done', finishReason: 'stop' }])).waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator'))
            .toMatchObject({ status: 'waiting_retry', error: { code: 'NARRATOR_EMPTY_RESPONSE' } });
        expect(serializedAuthority()).not.toContain(SECRET);
    });

    test('a reasoning-only reply at the output limit fails once with the relevant setting', async () => {
        const queued = queue();
        await coordinator(scriptedProvider([
            { type: 'reasoning', text: 'Still thinking.' }, { type: 'delta', text: ' ' }, { type: 'done', finishReason: 'length' },
        ])).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.status).toBe('barrier_failed');
        expect(run.jobs.find(job => job.kind === 'narrator')).toMatchObject({ status: 'failed', attempts: 1,
            error: { code: 'NARRATOR_OUTPUT_LIMIT', message: expect.stringContaining('lower reasoning effort') } });
        expect(run.assistantMessage).toBeNull();
    });

    test('a missing required key is explained without dispatch or a blind retry', async () => {
        const profile = multihog.saveGenerationProfile({ name: 'Named cloud key', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'missing-key-profile' });
        const queued = queue({ profile: null, queue: { profileId: profile.id } });
        const dispatch = jest.fn();
        await coordinator({ dispatch }).waitForIdle();
        expect(dispatch).not.toHaveBeenCalled();
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator')).toMatchObject({
            status: 'failed', attempts: 1, error: { code: 'PROVIDER_SECRET_MISSING', message: expect.stringContaining('missing a required API key') },
        });
    });

    test('a truncated HTTP stream cannot promote a partial reply or queue post-turn agents', async () => {
        const queued = queue();
        const partial = 'Unfinished reply. '.repeat(200);
        const dispatcher = createProviderDispatcher({ directories, readSecret,
            fetchImpl: async () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: partial } }] })}\n\n`),
        });
        await coordinator(dispatcher).waitForIdle();
        const run = multihog.getGenerationRun(queued.runId);
        expect(run.jobs.find(job => job.kind === 'narrator')).toMatchObject({
            status: 'waiting_retry', error: { code: 'PROVIDER_STREAM_INCOMPLETE' },
        });
        expect(run.draft.payload.mes).toBe(partial);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        expect(run.jobs.some(job => job.kind === 'state-tracker')).toBe(false);
    });

    test('an accepted abort cancels the upstream request and releases the writer for a new turn', async () => {
        const queued = queue();
        let dispatched;
        const started = new Promise(resolve => { dispatched = resolve; });
        let canceled = false;
        const worker = coordinator({ async *dispatch(request) {
            dispatched(request);
            await new Promise(resolve => request.signal.addEventListener('abort', () => { canceled = true; resolve(); }, { once: true }));
            // Even an endpoint that closes without throwing cannot finalize.
        } });
        worker.runOnce();
        const request = await started;
        expect(request.signal.aborted).toBe(false);
        worker.abortGeneration(queued.runId);
        await worker.waitForIdle();
        expect(canceled).toBe(true);
        expect(worker.inFlight.size).toBe(0);
        expect(multihog.getGenerationRun(queued.runId).status).toBe('aborted');
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        const identity = chats.getLoadIdentity(chat.chatId);
        const next = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: identity.revision,
            loadToken: identity.loadToken, mutationId: 'turn-after-abort',
            profileId: multihog.getGenerationRun(queued.runId).profile.id,
            userMessage: { is_user: true, mes: 'Try again.' } });
        await coordinator(scriptedProvider([{ type: 'delta', text: 'Next reply.' }, { type: 'done' }])).waitForIdle();
        expect(multihog.getGenerationRun(next.runId).status).toBe('finalized');
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('Next reply.');
    });

    test('stopping after text streams commits the partial reply and includes it in the next prompt', async () => {
        const queued = queue();
        const opening = 'The door opens'.padEnd(2048, ' ');
        const partial = opening + 'to reveal';
        let streamReady;
        const ready = new Promise(resolve => { streamReady = resolve; });
        const worker = coordinator({ async *dispatch({ signal }) {
            yield { type: 'delta', text: opening };
            yield { type: 'delta', text: 'to reveal' };
            streamReady();
            await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        } });
        worker.runOnce();
        await ready;
        expect(multihog.getGenerationRun(queued.runId).draft.payload.mes).toBe(opening);

        const options = { expectedRevision: queued.revision, mutationId: 'stop-partial-reply' };
        const stopped = worker.abortGeneration(queued.runId, options);
        await worker.waitForIdle();
        expect(stopped.run).toMatchObject({ status: 'aborted', draft: null, assistantMessage: {
            payload: { mes: partial, extra: { streaming: false } },
        } });
        expect(stopped.run.jobs.find(job => job.kind === 'narrator')?.status).toBe('cancelled');
        expect(stopped.run.jobs.every(job => ['pre-prompt-context', 'prompt-snapshot', 'narrator'].includes(job.kind))).toBe(true);
        expect(worker.abortGeneration(queued.runId, options).run.selectedVariantId).toBe(stopped.run.selectedVariantId);

        close();
        open();
        const restored = chats.getChat(chat.chatId);
        expect(restored.messages.map(message => message.mes)).toEqual(['Enter the mine.', partial]);
        const next = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: restored.revision,
            loadToken: restored.loadToken, mutationId: 'turn-after-partial',
            profileId: stopped.run.profile.id, userMessage: { is_user: true, mes: 'What is inside?' } });
        await coordinator(scriptedProvider([{ type: 'delta', text: 'A staircase.' }, { type: 'done' }])).waitForIdle();
        expect(multihog.getGenerationRun(next.runId).promptSnapshot.chat.messages)
            .toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ mes: partial }) }));
    });

    test('a live worker renews long-running jobs without consuming retries, then stops renewing after abort', async () => {
        const queued = queue();
        jest.useFakeTimers();
        let dispatched;
        const started = new Promise(resolve => { dispatched = resolve; });
        const worker = coordinator({ async *dispatch(request) {
            dispatched(request);
            await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
        } });
        const renew = jest.spyOn(multihog, 'renewJobLease');
        try {
            worker.runOnce();
            await started;
            await jest.advanceTimersByTimeAsync(6 * 60_000);
            const job = multihog.getGenerationRun(queued.runId).jobs.find(item => item.kind === 'narrator');
            expect(job).toMatchObject({ status: 'running', attempts: 1 });
            const row = multihog.database.prepare('SELECT lease_expires_at FROM multihog_generation_jobs WHERE id = ?').get(job.id);
            expect(row.lease_expires_at).toBeGreaterThan(Date.now());
            expect(worker.runOnce()).toBe(0);
            expect(renew).toHaveBeenCalledTimes(7); // Dispatch plus six heartbeats.
            worker.abortGeneration(queued.runId);
            await worker.waitForIdle();
            await jest.advanceTimersByTimeAsync(2 * 60_000);
            expect(renew).toHaveBeenCalledTimes(7);
        } finally {
            worker.stop();
            renew.mockRestore();
            jest.useRealTimers();
        }
    });

    test('shutdown cancels a Narrator without late database writes and restart retains its frozen input', async () => {
        const queued = queue();
        let dispatched;
        const started = new Promise(resolve => { dispatched = resolve; });
        const worker = coordinator({ async *dispatch(request) {
            dispatched(request);
            await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
            yield { type: 'delta', text: 'Late output that must not commit.' };
        } });
        worker.runOnce();
        const originalRequest = await started;
        const originalRun = multihog.getGenerationRun(queued.runId);
        const pending = [...worker.inFlight.values()].map(value => value.execution);
        const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            worker.stop();
            close();
            await Promise.all(pending);
            expect(errors).not.toHaveBeenCalled();
        } finally { errors.mockRestore(); }
        open();
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator'))
            .toMatchObject({ status: 'running', attempts: 1 });
        // Model a process restart once its old writer lease has expired.
        multihog.database.prepare('UPDATE multihog_generation_jobs SET lease_expires_at = 0 WHERE id = ?').run(queued.narratorJobId);
        // Expiry schedules the defensive retry delay; advance that delay too.
        multihog.claimNextJob({ kinds: ['narrator'] });
        multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(queued.narratorJobId);
        const other = chats.createChat({ kind: 'character', ownerKey: 'other-owner', name: 'Other campaign', mutationId: 'restart-other-chat' });
        multihog.saveGenerationProfile({ ...originalRun.profile, config: { model: 'changed-after-queue' },
            expectedRevision: originalRun.profile.revision, mutationId: 'change-profile-during-restart' });
        const capture = {};
        await coordinator(scriptedProvider([{ type: 'delta', text: 'Restarted reply.' }, { type: 'done' }], capture)).waitForIdle();
        expect(capture.requests[0].profile.config.model).toBe(originalRequest.profile.config.model);
        expect(capture.requests[0].messages).toEqual(originalRequest.messages);
        const completed = multihog.getGenerationRun(queued.runId);
        expect(completed.status).toBe('finalized');
        expect(completed.chatId).toBe(chat.chatId);
        expect(chats.getChat(chat.chatId).messages.map(message => message.mes)).toEqual(['Enter the mine.', 'Restarted reply.']);
        expect(chats.getChat(other.chatId).messages).toHaveLength(0);
    });

    test('a required agent cannot be aborted with the saved reply or block another chat’s Narrator', async () => {
        const queued = queue();
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-before-required-agent', payload: { mes: 'A committed reply.' } });
        let dispatched;
        let release;
        const started = new Promise(resolve => { dispatched = resolve; });
        const blocked = new Promise(resolve => { release = resolve; });
        const worker = coordinator({ async *dispatch(request) {
            if (request.purpose === 'state-tracker') { dispatched(request); await blocked; }
            yield { type: 'delta', text: request.purpose === 'narrator' ? 'Another campaign can continue.' : 'NO_CHANGES_DETECTED' };
            yield { type: 'done' };
        } });
        worker.runOnce();
        const request = await started;
        try {
            expect(() => worker.abortGeneration(queued.runId))
                .toThrow(expect.objectContaining({ code: 'TURN_BARRIER_ABORT_REJECTED' }));
            expect(request.signal.aborted).toBe(false);
            const other = chats.createChat({ kind: 'character', ownerKey: 'other', name: 'Other campaign', mutationId: 'other-chat' });
            const otherTurn = chats.queueGeneration({ chatId: other.chatId, expectedRevision: other.revision, loadToken: other.loadToken,
                profileId: multihog.getGenerationRun(queued.runId).profile.id, mutationId: 'other-turn', userMessage: { is_user: true, mes: 'Continue.' } });
            worker.runOnce();
            const narratorWork = [...worker.inFlight.values()].find(work => work.runId === otherTurn.runId);
            expect(narratorWork).toBeDefined();
            await narratorWork.execution;
            expect(chats.getChat(other.chatId).messages.at(-1).mes).toBe('Another campaign can continue.');
            expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'state-tracker').status).toBe('running');
        } finally { release(); }
        await worker.waitForIdle();
        expect(multihog.getGenerationRun(queued.runId).status).toBe('finalized');
        expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('A committed reply.');
    });

    test('an explicit post-turn abort cancels a running State Tracker while keeping the saved reply', async () => {
        const queued = queue();
        new GenerationCoordinator(multihog).runOnce();
        const narrator = multihog.claimNextJob({ kinds: ['narrator'] });
        chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
            mutationId: 'finalize-before-explicit-stop', payload: { mes: 'A committed reply.' } });
        let dispatched;
        let release;
        const started = new Promise(resolve => { dispatched = resolve; });
        const blocked = new Promise(resolve => { release = resolve; });
        const worker = coordinator({ async *dispatch(request) {
            if (request.purpose === 'state-tracker') { dispatched(request); await blocked; }
            yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
            yield { type: 'done' };
        } });
        worker.runOnce();
        const request = await started;
        try {
            const stopped = worker.abortGeneration(queued.runId, { cancelPostTurn: true, mutationId: 'stop-post-turn-tracker' });
            expect(stopped.aborted).toBe(true);
            expect(stopped.run.status).toBe('aborted');
            expect(request.signal.aborted).toBe(true);
            expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
            expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('A committed reply.');
        } finally { release(); }
        await worker.waitForIdle();
    });

    test('an endless tool loop fails without publishing partial text or executing the over-limit call', async () => {
        const queued = queue();
        const execute = jest.fn(async () => ({ ok: true }));
        const capture = {};
        await coordinator(scriptedProvider((_request, round) => [
            { type: 'delta', text: 'Still thinking.' },
            { type: 'tool_call', id: `call-${round}`, name: 'test_tool', arguments: '{}' }, { type: 'done' },
        ], capture), { tools: { test_tool: { execute } } }).waitForIdle();
        expect(capture.requests).toHaveLength(9);
        expect(execute).toHaveBeenCalledTimes(8);
        expect(multihog.getGenerationRun(queued.runId).jobs.find(job => job.kind === 'narrator'))
            .toMatchObject({ status: 'waiting_retry', error: { code: 'NARRATOR_TOOL_LIMIT' } });
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
    });

    test('HTTP dispatch streams OpenAI-compatible chunks without exposing secrets', async () => {
        const seen = [];
        const dispatcher = createProviderDispatcher({
            directories,
            readSecret,
            fetchImpl: async (url, init) => {
                seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
                return sseResponse([
                    { choices: [{ delta: { content: 'Hello' } }] },
                    { choices: [{ delta: { content: ' world' }, finish_reason: 'stop' }] },
                ]);
            },
        });
        const events = [];
        const request = {
            profile: { provider: 'openrouter', config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' } },
            messages: [{ role: 'user', content: 'Hi' }],
        };
        for await (const event of dispatcher.dispatch(request)) events.push(event);
        expect(seen[0].headers.Authorization).toBe(`Bearer ${SECRET}`);
        expect(seen[0].headers['HTTP-Referer']).toBe('https://sillytavern.app');
        expect(seen[0].headers['X-Title']).toBe('SillyTavern');
        expect(seen[0].body.reasoning).toEqual({ exclude: true });
        expect(seen[0].url).toContain('openrouter.ai');
        expect(request.publicRequest.headers.Authorization).toBe('[redacted]');
        expect(JSON.stringify(request.publicRequest)).not.toContain(SECRET);
        expect(events.map(event => event.type)).toEqual(['delta', 'delta', 'done']);
        expect(events[0].text + events[1].text).toBe('Hello world');
    });

    test('reads assistant text from content parts and a final message payload', async () => {
        expect(extractCompletionText([{ type: 'text', text: 'The ' }, { type: 'text', text: 'gate.' }])).toBe('The gate.');
        const seen = [];
        const dispatcher = createProviderDispatcher({
            directories,
            readSecret,
            fetchImpl: async () => sseResponse([
                { choices: [{ delta: { content: [{ type: 'text', text: 'Part' }] } }] },
                { choices: [{ message: { content: ' whole reply' }, finish_reason: 'stop' }] },
            ]),
        });
        for await (const event of dispatcher.dispatch({
            profile: { provider: 'openrouter', config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' } },
            messages: [{ role: 'user', content: 'Hi' }],
        })) seen.push(event);
        expect(seen.filter(event => event.type === 'delta').map(event => event.text)).toEqual(['Part']);
        expect(seen.at(-1)).toMatchObject({ type: 'done' });

        const messageOnly = [];
        const fallback = createProviderDispatcher({
            directories,
            readSecret,
            fetchImpl: async () => sseResponse([
                { choices: [{ message: { content: [{ type: 'text', text: 'whole reply' }] }, finish_reason: 'stop' }] },
            ]),
        });
        for await (const event of fallback.dispatch({
            profile: { provider: 'openrouter', config: { model: 'test/model' }, secretRefs: { apiKey: 'api_key_openrouter' } },
            messages: [{ role: 'user', content: 'Hi' }],
        })) messageOnly.push(event);
        expect(messageOnly[0]).toMatchObject({ type: 'delta', text: 'whole reply' });
    });

    test('executeNarratorJob refuses to run before a prompt snapshot exists', async () => {
        const queued = queue();
        const job = { id: queued.narratorJobId, runId: queued.runId, leaseToken: 'none', payload: {} };
        await expect(executeNarratorJob({
            repository: multihog, chats, job, provider: scriptedProvider([]), directories, readSecret,
        })).rejects.toMatchObject({ code: 'PROMPT_SNAPSHOT_REQUIRED' });
    });

    test('logNarratorToolResult logs the explicit tool call and result while redacting secrets', () => {
        const info = jest.spyOn(console, 'info').mockImplementation(() => {});
        try {
            logNarratorToolResult({
                runId: 'run-1',
                jobId: 'job-1',
                call: { id: 'call-1', name: 'RollTheDice', arguments: '{"formula":"1d20+6","dc":13}' },
                result: `Rolled 7 with ${SECRET}`,
                secrets: { apiKey: SECRET },
                logProviderTraffic: true,
            });
            expect(info).toHaveBeenCalledTimes(1);
            const logged = String(info.mock.calls[0][0]);
            expect(logged).toContain('[Multihog Generation] narrator tool result (run run-1, job job-1, status ok)');
            expect(logged).toContain('Tool call\nRollTheDice (call-1)\n{"formula":"1d20+6","dc":13}');
            expect(logged).toContain('Tool result\nRolled 7 with [redacted]');
            expect(logged).not.toContain(SECRET);
        } finally {
            info.mockRestore();
        }
    });
});
