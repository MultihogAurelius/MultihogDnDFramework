import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { setConfigFilePath } from '../src/util.js';

setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeAppStateRoot, closeAppStateRepository } = await import('../src/app-state/registry.js');
const { initializeChatStateRoot, closeChatStateRepository } = await import('../src/chat-state/registry.js');
const { initializeMultihogRoot, closeMultihogRepository } = await import('../src/multihog/registry.js');
const { router } = await import('../src/endpoints/generation.js');

/** Real HTTP routes, SQLite repositories, worker, and SSE; no production user data. */
describe('generation HTTP restart and reconnect acceptance', () => {
    let directories, server, url, chats, lore, multihog, chat;
    const captures = [];
    const partial = 'A durable streamed batch. '.repeat(100);
    const controllers = [];
    let started, announce, release;

    function open() {
        initializeAppStateRoot(directories.root);
        lore = new LorebookRepository(directories.root, { worldsDirectory: directories.worlds });
        chats = initializeChatStateRoot(directories);
        multihog = initializeMultihogRoot(directories.root, { directories, chats, lore,
            readSecret: () => 'fixture-secret',
            provider: { async *dispatch(request) {
                captures.push({ purpose: request.purpose, profile: request.profile, messages: request.messages });
                if (request.purpose !== 'narrator') {
                    yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
                    yield { type: 'done' };
                    return;
                }
                yield { type: 'delta', text: partial };
                announce(request);
                await new Promise(resolve => {
                    release = resolve;
                    request.signal.addEventListener('abort', resolve, { once: true });
                });
                yield { type: 'delta', text: 'Completed.' };
                yield { type: 'done' };
            } },
        });
    }

    function close() {
        closeMultihogRepository(directories.root);
        closeChatStateRepository(directories.root);
        lore?.close(); lore = null;
        closeAppStateRepository(directories.root);
    }

    async function post(route, body = {}) {
        const response = await fetch(`${url}${route}`, { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return { status: response.status, body: await response.json() };
    }

    beforeEach(async () => {
        captures.length = 0;
        started = new Promise(resolve => { announce = resolve; });
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generation-http-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'HTTP fixture', mutationId: 'create' });
        multihog.saveGenerationProfile({ id: 'http-profile', name: 'HTTP profile', provider: 'openai',
            config: { model: 'frozen-model' }, secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
        const app = express();
        app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/generation', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        url = `http://127.0.0.1:${server.address().port}/api/generation`;
    });

    afterEach(async () => {
        for (const controller of controllers.splice(0)) controller.abort();
        close();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    function queue() {
        return post('/start', { chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'http-turn', profileId: 'http-profile', userMessage: { is_user: true, mes: 'Proceed.' } });
    }

    test('disconnect, worker restart, and SSE reconnect publish one canonical reply and finish its barrier', async () => {
        const queued = await queue();
        expect(queued.status).toBe(202);
        const firstRequest = await started;
        const controller = new AbortController(); controllers.push(controller);
        const response = await fetch(`${url}/${queued.body.runId}/events`, { signal: controller.signal });
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let wire = '';
        while (!wire.includes(partial)) {
            const chunk = await reader.read();
            expect(chunk.done).toBe(false);
            wire += decoder.decode(chunk.value, { stream: true });
        }
        expect(wire).toContain('generation:snapshot');
        const cursor = [...wire.matchAll(/^id: (\d+)/gm)].at(-1)?.[1] || '0';
        controller.abort();
        // Losing the subscriber does not abort the server-owned job.
        expect(firstRequest.signal.aborted).toBe(false);
        expect(multihog.getGenerationRun(queued.body.runId).draft.payload.mes).toBe(partial);
        close();
        expect(firstRequest.signal.aborted).toBe(true);
        await new Promise(resolve => setImmediate(resolve));
        started = new Promise(resolve => { announce = resolve; });
        open();
        multihog.saveGenerationProfile({ id: 'http-profile', name: 'HTTP profile', provider: 'openai',
            config: { model: 'changed-model' }, secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 1, mutationId: 'change-profile' });
        const oldJob = queued.body.narratorJobId;
        multihog.database.prepare('UPDATE multihog_generation_jobs SET lease_expires_at = 0 WHERE id = ?').run(oldJob);
        multihog.claimNextJob({ kinds: ['narrator'] });
        multihog.database.prepare('UPDATE multihog_generation_jobs SET next_attempt_at = 0 WHERE id = ?').run(oldJob);
        const secondRequest = await started;
        expect(secondRequest.profile.config.model).toBe('frozen-model');
        expect(secondRequest.messages).toEqual(firstRequest.messages);
        expect(captures.filter(request => request.purpose === 'narrator')).toHaveLength(2);
        const resumed = await fetch(`${url}/${queued.body.runId}/events`, { headers: { 'Last-Event-ID': cursor } });
        release();
        const completedWire = await resumed.text();
        expect(completedWire).toContain('"status":"finalized"');
        expect(completedWire).not.toContain('fixture-secret');
        const snapshot = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(snapshot.assistantMessage.payload.mes).toBe(`${partial}Completed.`);
        expect(snapshot.jobs.every(job => ['succeeded', 'waived'].includes(job.status))).toBe(true);
        expect(chats.getChat(chat.chatId).messages).toHaveLength(2);
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(0);
        expect(multihog.getJobsStatus({ chatId: chat.chatId }).generationReady).toBe(true);
        expect(multihog.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    }, 15_000);

    test('the public abort route cancels the actual worker instead of only changing its database status', async () => {
        const queued = await queue();
        const request = await started;
        const result = await post(`/${queued.body.runId}/abort`);
        expect(result.status).toBe(200);
        expect(request.signal.aborted).toBe(true);
        const snapshot = await (await fetch(`${url}/${queued.body.runId}`)).json();
        expect(snapshot.status).toBe('aborted');
        expect(snapshot.draft).toBeNull();
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
    });
});
