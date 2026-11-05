import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { measureProviderRequest } from '../src/multihog/provider-accounting.js';

describe('utility job lease ownership', () => {
    let directories, app, chats, lore, repository, queued, clock;
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'utility-lease-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root); lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        repository = new MultihogRepository(root);
        const profile = repository.saveGenerationProfile({ name: 'Slow utility', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
        queued = repository.queueUtilityRun({ callerId: 'test-utility', purpose: 'Lease test', scope: 'global', profileId: profile.id,
            expectedProfileRevision: profile.revision, messages: [{ role: 'user', content: 'Hello.' }], mutationId: 'queue' });
        clock = Date.now();
        jest.spyOn(Date, 'now').mockImplementation(() => clock);
    });
    afterEach(() => {
        jest.restoreAllMocks();
        repository?.close(); chats?.close(); lore?.close(); app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });
    const row = repository => repository.database.prepare('SELECT * FROM multihog_utility_runs').get();
    test('renewal extends only a live owning lease without consuming another attempt', () => {
        const run = repository.claimNextUtilityRun();
        clock += 60_000;
        const result = repository.renewUtilityLease({ runId: run.id, leaseToken: run.leaseToken });
        expect(result.leaseExpiresAt).toBe(clock + 180_000);
        expect(row(repository).attempt_count).toBe(1);
        expect(repository.claimNextUtilityRun()).toBeNull();
    });
    test('a different writer and an expired owner cannot renew the lease', () => {
        const run = repository.claimNextUtilityRun();
        const expires = row(repository).lease_expires_at;
        expect(() => repository.renewUtilityLease({ runId: run.id, leaseToken: 'wrong' })).toThrow(expect.objectContaining({ code: 'UTILITY_LEASE_CONFLICT' }));
        expect(row(repository).lease_expires_at).toBe(expires);
        clock = expires;
        expect(() => repository.renewUtilityLease({ runId: run.id, leaseToken: run.leaseToken })).toThrow(expect.objectContaining({ code: 'UTILITY_LEASE_CONFLICT' }));
    });
    test('an expired utility worker closes its open provider measurement before retrying', () => {
        const run = repository.claimNextUtilityRun();
        const requestId = crypto.randomUUID();
        repository.recordProviderAccounting({ kind: 'utility', runId: run.id, leaseToken: run.leaseToken },
            { phase: 'start', requestId, footprint: measureProviderRequest({ model: 'test/model', messages: [] }) });
        clock = row(repository).lease_expires_at;
        expect(repository.claimNextUtilityRun()).toBeNull();
        expect(repository.getUtilityRun(run.id)).toMatchObject({ status: 'waiting_retry',
            providerAccounting: [{ requestId, status: 'cancelled', usageStatus: 'missing', usage: null }] });
    });
    test('cancelled work cannot be resurrected through renewal', () => {
        const run = repository.claimNextUtilityRun();
        repository.abortUtilityRun({ runId: run.id, mutationId: 'abort' });
        expect(() => repository.renewUtilityLease({ runId: run.id, leaseToken: run.leaseToken })).toThrow(expect.objectContaining({ code: 'UTILITY_LEASE_CONFLICT' }));
        expect(row(repository).status).toBe('cancelled');
    });
    function slowProvider() {
        let ready, release, signal;
        const started = new Promise(resolve => { ready = resolve; });
        const blocked = new Promise(resolve => { release = resolve; });
        return { started, release: () => release(), get signal() { return signal; }, provider: {
            async *dispatch(request) {
                signal = request.signal; ready(); await blocked;
                // Deliberately ignore cancellation: the coordinator must still fence this writer.
                yield { type: 'delta', text: 'Complete reply.' };
                yield { type: 'done', finishReason: 'stop' };
            },
        } };
    }
    function heartbeatHarness() {
        let heartbeat;
        const timer = { unref() {} };
        jest.spyOn(globalThis, 'setInterval').mockImplementation(callback => { heartbeat = callback; return timer; });
        const clear = jest.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});
        return { beat() { heartbeat(); }, clear, timer };
    }
    test('a model taking longer than its initial lease still acknowledges exactly one result', async () => {
        const timers = heartbeatHarness(), slow = slowProvider();
        const coordinator = new GenerationCoordinator(repository, { chats, directories, provider: slow.provider, readSecret: () => 'test-secret' });
        expect(coordinator.runOnce()).toBe(1);
        await slow.started;
        clock += 120_000; timers.beat();
        clock += 120_000; timers.beat();
        expect(row(repository).lease_expires_at).toBe(clock + 180_000);
        slow.release();
        await coordinator.waitForIdle();
        expect(repository.getUtilityRun(queued.runId)).toMatchObject({ status: 'succeeded', attempts: 1, output: { content: 'Complete reply.' } });
        expect(timers.clear).toHaveBeenCalledWith(timers.timer);
    });
    test('loss of lease ownership cancels dispatch and prevents even a cancellation-ignoring provider from publishing', async () => {
        const timers = heartbeatHarness(), slow = slowProvider();
        const coordinator = new GenerationCoordinator(repository, { chats, directories, provider: slow.provider, readSecret: () => 'test-secret' });
        coordinator.runOnce(); await slow.started;
        repository.abortUtilityRun({ runId: queued.runId, mutationId: 'external-abort' });
        timers.beat();
        expect(slow.signal.aborted).toBe(true);
        slow.release(); await coordinator.waitForIdle();
        expect(repository.getUtilityRun(queued.runId)).toMatchObject({ status: 'cancelled', output: null });
        expect(timers.clear).toHaveBeenCalledWith(timers.timer);
    });
});
