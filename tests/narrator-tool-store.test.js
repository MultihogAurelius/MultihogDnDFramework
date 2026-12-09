import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { commitNarratorTool, readNarratorToolResults } from '../src/multihog/narrator-tool-store.js';
import { executeNarratorJob } from '../src/multihog/narrator-executor.js';
import { readVariantEffect } from '../src/multihog/variant-effects.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

describe('durable first-party Narrator tools', () => {
    let directories, app, lore, chats, repository, chat, queued, job;
    function open() {
        app = new AppStateRepository(directories.root);
        lore = new LorebookRepository(directories.root);
        chats = new ChatStateRepository(directories, { importExisting: false });
        repository = new MultihogRepository(directories.root);
    }
    function close() { repository.close(); chats.close(); lore.close(); app.close(); }
    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-tools-'));
        directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({ kind: 'character', ownerKey: 'sera', name: 'Campaign', messages: [], mutationId: 'create' });
        const profile = repository.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'test/model' },
            secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
        queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
            mutationId: 'queue', userMessage: { is_user: true, mes: 'Enter the hall.' }, profileId: profile.id });
        new GenerationCoordinator(repository).runOnce();
        job = repository.claimNextJob({ kinds: ['narrator'] });
    });
    afterEach(() => { close(); fs.rmSync(directories.root, { recursive: true, force: true }); });
    const call = { id: 'map-call', name: 'CreateAreaMap', arguments: '{"site":"Old Hall"}', assistantContent: 'At the threshold.' };
    function request() {
        return { job, call, lore, loreWrite: { expectedScopeRevision: 0, expectedBookRevisions: { Atlas: 0 },
            operations: [{ op: 'create', book: 'Atlas', category: 'LOC', label: 'Old Hall', content: 'A mapped hall.', keys: ['Old Hall'] }],
            scopeState: { campaignBooks: ['Atlas'] } }, renderResult: result => ({ saved: result.created[0].id }) };
    }
    function finalize() {
        return chats.finalizeGeneration({ runId: queued.runId, jobId: job.id, leaseToken: job.leaseToken,
            mutationId: 'finalize', payload: { is_user: false, name: 'Narrator', mes: 'You enter the hall.' } });
    }

    test('map, undo, pending effects and tool answer roll back together and promote onto the real variant', () => {
        repository.testHooks.beforeCommit = () => { throw new Error('injected tool commit failure'); };
        expect(() => commitNarratorTool(repository, request())).toThrow('injected tool commit failure');
        delete repository.testHooks.beforeCommit;
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([]);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        const result = commitNarratorTool(repository, request());
        expect(result.saved).toMatch(/^LOC:/);
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([{ call, result }]);
        expect(repository.database.prepare('SELECT effects_bytes FROM multihog_narrator_tools').get().effects_bytes).toBeGreaterThan(0);
        expect(commitNarratorTool(repository, request())).toEqual(result);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        const finalized = finalize();
        const effect = readVariantEffect(repository.database, finalized.variantId);
        expect(effect.lore.entries[result.saved]).toMatchObject({ before: null, after: { label: 'Old Hall' } });
        expect(repository.database.prepare('SELECT effects, effects_bytes FROM multihog_narrator_tools').get())
            .toMatchObject({ effects: null, effects_bytes: 0 });
    });

    test('an interrupted acknowledgement returns the committed tool answer without another lore mutation', () => {
        repository.testHooks.afterCommit = () => { throw new Error('interrupted acknowledgement'); };
        expect(() => commitNarratorTool(repository, request())).toThrow('interrupted acknowledgement');
        delete repository.testHooks.afterCommit;
        const result = commitNarratorTool(repository, request());
        expect(result.saved).toMatch(/^LOC:/);
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
        expect(readNarratorToolResults(repository.database, queued.runId)).toHaveLength(1);
    });

    test('restart resumes provider context from the saved tool result instead of executing it again', async () => {
        const result = commitNarratorTool(repository, request());
        close(); open();
        let received;
        const provider = { async *dispatch(input) { received = input; yield { type: 'delta', text: 'You enter the hall.' }; } };
        await executeNarratorJob({ repository, chats, lore, job, directories, provider, readSecret: () => 'test-key',
            tools: { CreateAreaMap: { execute: () => { throw new Error('Tool must not rerun'); } } } });
        expect(received.messages).toEqual(expect.arrayContaining([
            expect.objectContaining({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) }),
            expect.objectContaining({ role: 'assistant', content: call.assistantContent }),
        ]));
        const run = repository.getGenerationRun(queued.runId);
        expect(readVariantEffect(repository.database, run.selectedVariantId).lore.entries[result.saved].after.label).toBe('Old Hall');
        expect(chats.getChat(chat.chatId).messages).toMatchObject([
            { is_user: true },
            { is_system: true, extra: { source_run_id: queued.runId, tool_invocations: [{ id: call.id, result: JSON.stringify(result) }] } },
            { message_id: queued.assistantMessageId, mes: 'You enter the hall.' },
        ]);
    });

    test('corrupt-primary recovery restores the tool response and pending map effects together', async () => {
        await maintainRecoveryBases(chats);
        const result = commitNarratorTool(repository, request());
        const expected = lore.getBook('Atlas');
        close();
        fs.writeFileSync(path.join(directories.root, 'user-state.sqlite3'), 'corrupt disposable tool database');
        recoverUserStateDatabase(directories); open();
        expect(lore.getBook('Atlas')).toEqual(expected);
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([{ call, result }]);
        const finalized = finalize();
        expect(readVariantEffect(repository.database, finalized.variantId).lore.entries[result.saved].after.label).toBe('Old Hall');
        expect(repository.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });

    test('a corrupt pending effect prevents assistant promotion without losing its draft or map', () => {
        commitNarratorTool(repository, request());
        repository.database.prepare("UPDATE multihog_narrator_tools SET effects_checksum = 'corrupt'").run();
        expect(() => finalize()).toThrow(expect.objectContaining({ code: 'TOOL_EFFECT_CORRUPT' }));
        expect(chats.getChat(chat.chatId).messages).toHaveLength(1);
        expect(chats.getChat(chat.chatId).drafts).toHaveLength(1);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
    });

    test('a reused call identity with different arguments cannot rewrite committed lore', () => {
        const result = commitNarratorTool(repository, request());
        expect(() => commitNarratorTool(repository, { ...request(), call: { ...call, arguments: '{}' } }))
            .toThrow(expect.objectContaining({ status: 409 }));
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([{ call, result }]);
        expect(lore.catalog({ scopeId: chat.chatId })).toHaveLength(1);
    });

    test('an oversized tool answer rolls back lore and its history', () => {
        expect(() => commitNarratorTool(repository, { ...request(), renderResult: () => 'x'.repeat(2 * 1024 * 1024) }))
            .toThrow(expect.objectContaining({ code: 'TOOL_TRANSCRIPT_LIMIT' }));
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(lore.listHistory(chat.chatId)).toEqual([]);
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([]);
    });

    test('a tool cannot adopt a foreign book by choosing its name', () => {
        lore.commitEntries({ scopeId: 'foreign', mutationId: 'foreign-create',
            operations: [{ op: 'create', book: 'Atlas', category: 'LOC', label: 'Private Hall', content: 'Private.' }] });
        expect(() => commitNarratorTool(repository, request()))
            .toThrow(expect.objectContaining({ code: 'JOB_LORE_SCOPE_CONFLICT' }));
        expect(lore.catalog({ scopeId: chat.chatId })).toEqual([]);
        expect(lore.catalog({ scopeId: 'foreign' })).toHaveLength(1);
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([]);
    });

    test('pending effects store only changed scope fields and report bounded storage', () => {
        const scope = lore.saveScopeState({ scopeId: chat.chatId, expectedRevision: 0,
            mutationId: 'scope', state: { routerLog: ['unchanged context '.repeat(20000)] } });
        const input = request();
        input.loreWrite.expectedScopeRevision = scope.revision;
        input.loreWrite.scopeState.routerLog = ['unchanged context '.repeat(20000)];
        commitNarratorTool(repository, input);
        const status = repository.getStatus();
        expect(status.narratorToolRows).toBe(1);
        expect(status.pendingNarratorEffectBytes).toBeLessThan(10000);
        expect(status.narratorToolBytes).toBeGreaterThan(0);
        finalize();
        expect(repository.getStatus().pendingNarratorEffectBytes).toBe(0);
    });

    test('Stop releases pending reply effects but preserves the already acknowledged map and bounded undo', () => {
        const result = commitNarratorTool(repository, request());
        const revision = chats.getChat(chat.chatId).revision;
        repository.abortGeneration(queued.runId, { expectedRevision: revision, mutationId: 'stop' });
        expect(repository.getGenerationRun(queued.runId).status).toBe('aborted');
        expect(repository.getStatus().pendingNarratorEffectBytes).toBe(0);
        expect(lore.readEntries([result.saved])[0].entry.comment).toBe('Old Hall');
        expect(lore.listHistory(chat.chatId)).toHaveLength(1);
        expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([{ call, result }]);
        expect(chats.getChat(chat.chatId).drafts).toEqual([]);
    });
});
