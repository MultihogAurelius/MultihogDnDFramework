import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeEach, afterEach, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { readPromptInspection } from '../src/multihog/prompt-inspection.js';
import { composeNarratorMessages } from '../public/scripts/multihog/prompt-snapshot.js';

let root, dirs, app, chats, lore, state, chat, queued, messageId;
const secret = 'sk-inspection-fixture';
const identity = id => chats.getLoadIdentity(id);
const input = (id = chat.chatId, message = messageId) => ({ chatId: id, expectedRevision: identity(id).revision, loadToken: identity(id).loadToken, messageId: message });
const inspect = body => readPromptInspection(state, chats, body, { directories: dirs, readSecret: () => secret });
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-inspection-'));
    dirs = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    Object.values(dirs).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
    app = new AppStateRepository(root); lore = new LorebookRepository(root); chats = new ChatStateRepository(dirs, { importExisting: false }); state = new MultihogRepository(root);
    chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Prompt inspection', mutationId: 'create' });
    const profile = state.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'fixture/model' },
        secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
    queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        mutationId: 'turn', userMessage: { name: 'User', is_user: true, mes: 'Inspect the ferry. ' + secret }, profileId: profile.id });
    const pre = state.claimNextJob(); state.completeJob({ jobId: pre.id, leaseToken: pre.leaseToken });
    new GenerationCoordinator(state).runOnce();
    const narrator = state.claimNextJob({ kinds: ['narrator'] });
    chats.finalizeGeneration({ runId: queued.runId, jobId: narrator.id, leaseToken: narrator.leaseToken,
        mutationId: 'finish', payload: { name: 'Narrator', is_user: false, mes: 'The ferry waits.' } });
    messageId = state.getGenerationRun(queued.runId).assistantMessageId;
});
afterEach(() => { state.close(); chats.close(); lore.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('reads the frozen prompt for the selected UUID without writing or exposing configuration/secrets', () => {
    const before = state.database.prepare('SELECT COUNT(*) AS n FROM user_commit_ledger').get().n;
    const result = inspect(input());
    expect(result).toMatchObject({ available: true, chatId: chat.chatId, messageId, runId: queued.runId, inherited: false, provider: 'openrouter', model: 'fixture/model' });
    const expected = composeNarratorMessages(state.getGenerationRun(queued.runId).promptSnapshot);
    expect(result.messages).toEqual(JSON.parse(JSON.stringify(expected).replaceAll(secret, '[redacted]')));
    expect(result.accounting.accuracy).toBe('reference-text-only');
    expect(JSON.stringify(result)).not.toMatch(/sk-inspection-fixture|api_key_openrouter|secretRefs|loadToken|Authorization/);
    expect(state.database.prepare('SELECT COUNT(*) AS n FROM user_commit_ledger').get().n).toBe(before);
});
test('rejects foreign messages, stale revisions, stale selected variants and caller-supplied prompt/run data', () => {
    const other = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Other', mutationId: 'other' });
    expect(() => inspect(input(other.chatId))).toThrow(expect.objectContaining({ code: 'MESSAGE_NOT_FOUND' }));
    expect(() => inspect({ ...input(), expectedRevision: input().expectedRevision - 1 })).toThrow();
    expect(() => inspect({ ...input(), variantId: crypto.randomUUID() })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    expect(() => inspect({ ...input(), runId: queued.runId })).toThrow();
    expect(() => inspect({ ...input(), messages: [] })).toThrow();
});
test('reports unavailable retained evidence explicitly and fails closed on a corrupt snapshot', () => {
    const original = state.database.prepare('SELECT prompt_snapshot_json FROM multihog_generation_runs WHERE id=?').get(queued.runId).prompt_snapshot_json;
    const changed = JSON.parse(original); changed.contributions[0].content += 'corrupt';
    state.database.prepare('UPDATE multihog_generation_runs SET prompt_snapshot_json=? WHERE id=?').run(JSON.stringify(changed), queued.runId);
    expect(() => inspect(input())).toThrow(expect.objectContaining({ code: 'PROMPT_SNAPSHOT_CORRUPT' }));
    state.database.prepare("UPDATE multihog_generation_runs SET prompt_snapshot_json='{}' WHERE id=?").run(queued.runId);
    expect(inspect(input())).toMatchObject({ available: false, reason: 'NOT_RETAINED', messageId });
});
test('reads checksummed tool evidence with redaction and rejects transcript drift', () => {
    const call = JSON.stringify({ id: 'tool-call', name: 'InspectFerry', arguments: { note: secret } });
    const result = JSON.stringify({ answer: 'A ferry', privateEcho: secret });
    const checksum = value => crypto.createHash('sha256').update(value).digest('hex');
    state.database.prepare(`INSERT INTO multihog_narrator_tools(run_id,call_id,ordinal,call_json,call_checksum,result_json,result_checksum,committed_at)
        VALUES (?, ?, 0, ?, ?, ?, ?, ?)`).run(queued.runId, 'tool-call', call, checksum(call), result, checksum(result), Date.now());
    expect(inspect(input()).toolTranscript).toEqual([{ call: { id: 'tool-call', name: 'InspectFerry', arguments: { note: '[redacted]' } },
        result: { answer: 'A ferry', privateEcho: '[redacted]' } }]);
    state.database.prepare("UPDATE multihog_narrator_tools SET result_json='{}' WHERE run_id=?").run(queued.runId);
    expect(() => inspect(input())).toThrow(expect.objectContaining({ code: 'TOOL_TRANSCRIPT_CORRUPT' }));
});
test('branch variants retain provenance without duplicating or rewriting the source prompt', () => {
    let job; while ((job = state.claimNextJob())) state.completeJob({ jobId: job.id, leaseToken: job.leaseToken });
    const before = state.database.prepare('SELECT prompt_snapshot_json FROM multihog_generation_runs WHERE id=?').get(queued.runId).prompt_snapshot_json;
    const branch = chats.branchChat({ sourceChatId: chat.chatId, throughMessageId: messageId, name: 'Branch', targetChatId: crypto.randomUUID(),
        expectedRevision: identity(chat.chatId).revision, loadToken: identity(chat.chatId).loadToken, mutationId: 'branch' });
    const copy = chats.getChat(branch.chatId).messages.at(-1).message_id;
    expect(copy).not.toBe(messageId);
    expect(inspect(input(branch.chatId, copy))).toMatchObject({ available: true, inherited: true, sourceChatId: chat.chatId, runId: queued.runId });
    expect(state.database.prepare('SELECT prompt_snapshot_json FROM multihog_generation_runs WHERE id=?').get(queued.runId).prompt_snapshot_json).toBe(before);
});
