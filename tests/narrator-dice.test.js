import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test, expect, jest } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { createNarratorDiceTools, renderDiceToolResult } from '../src/multihog/dice-tools.js';
import { readNarratorToolResults } from '../src/multihog/narrator-tool-store.js';
import { executeNarratorJob } from '../src/multihog/narrator-executor.js';
import { maintainRecoveryBases } from '../src/app-state/backup.js';
import { recoverUserStateDatabase } from '../src/user-state/recovery.js';

let root, directories, app, chats, lore, repository, chat, queued, job;
function open() {
    app = new AppStateRepository(root); lore = new LorebookRepository(root);
    chats = new ChatStateRepository(directories, { importExisting: false }); repository = new MultihogRepository(root);
}
function close() { repository.close(); chats.close(); lore.close(); app.close(); }
function configure(values) {
    repository.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'campaign-config',
        expectedRevision: repository.getComponent('campaign', chat.chatId, 'campaign-config').revision,
        mutationId: crypto.randomUUID(), operations: Object.entries(values).map(([path, value]) => ({ type: 'set', path, value })) });
}
function queue() {
    const profile = repository.saveGenerationProfile({ name: 'Narrator', provider: 'openrouter', config: { model: 'fixture/model' },
        secretRefs: { apiKey: 'api_key_openrouter' }, expectedRevision: 0, mutationId: 'profile' });
    queued = chats.queueGeneration({ chatId: chat.chatId, expectedRevision: chat.revision, loadToken: chat.loadToken,
        mutationId: 'queue', userMessage: { is_user: true, mes: 'Try the lock.' }, profileId: profile.id });
    new GenerationCoordinator(repository).runOnce();
    job = repository.claimNextJob({ kinds: ['narrator'] });
}
function toolRequest(call, rollDie) {
    const run = repository.getGenerationRun(queued.runId);
    const tools = createNarratorDiceTools(run.promptSnapshot, { rollDie });
    return () => tools[call.name].execute(JSON.parse(call.arguments), { repository, job, toolCall: call });
}
const call = { id: 'dice-one', name: 'RollTheDice', arguments: JSON.stringify({ who: 'Sera', for: 'lock', formula: '1d20+3', dc: 15 }) };
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'narrator-dice-'));
    directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
    for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
    open(); chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Dice', mutationId: 'create', messages: [] });
    configure({ rngEnabled: true, diceFunctionTool: true, rngToolD20: true, rngToolD100: true });
});
afterEach(() => { close(); fs.rmSync(root, { recursive: true, force: true }); });

test('dice definitions are frozen with the prompt and server execution needs no browser tool', async () => {
    queue(); const snapshot = repository.getGenerationRun(queued.runId).promptSnapshot;
    expect(snapshot.diceTools.map(d => d.function.name)).toEqual(['RollTheDice', 'RollTheDiceD100']);
    configure({ rngToolD20: false, rngToolD100: false });
    const requests = [];
    const provider = { async *dispatch(request) {
        requests.push(request);
        if (requests.length === 1) yield { type: 'tool_call', ...call };
        else yield { type: 'delta', text: 'The lock opens.' };
    } };
    await executeNarratorJob({ repository, chats, lore, job, directories, provider, readSecret: () => 'fixture-key' });
    expect(requests[0].tools).toEqual(snapshot.diceTools);
    expect(requests[1].messages.find(m => m.role === 'tool').content).toContain('Sera (lock) rolls a 1d20+3 against DC 15.');
    expect(readNarratorToolResults(repository.database, queued.runId)).toHaveLength(1);
    expect(repository.getGenerationRun(queued.runId).status).not.toBe('awaiting_client_tool');
    expect(chats.getChat(chat.chatId).messages.at(-1).mes).toBe('The lock opens.');
});

test('the frozen All Tools pair executes targeted and flat rolls through the durable tool pipeline', () => {
    configure({ allToolsRng: true });
    queue();
    const snapshot = repository.getGenerationRun(queued.runId).promptSnapshot;
    expect(snapshot.diceTools.map(d => d.function.name)).toEqual(['RollTheDice', 'RollFlat']);
    expect(snapshot.rng).toEqual({});
    const flat = { id: 'flat-one', name: 'RollFlat', arguments: JSON.stringify({ who: 'Sera', for: 'damage', formula: '2d6+3' }) };
    const rollDie = jest.fn().mockReturnValueOnce(5).mockReturnValueOnce(6);
    const executeFlat = toolRequest(flat, rollDie);
    const flatResult = executeFlat();
    expect(JSON.parse(flatResult)).toMatchObject({ rolls: [5, 6], modifier: 3, total: 14 });
    expect(executeFlat()).toBe(flatResult);
    expect(rollDie).toHaveBeenCalledTimes(2);
    expect(JSON.parse(toolRequest(call, () => 12)())).toMatchObject({ rolls: [12], modifier: 3, total: 15, dc: 15, outcome: 'SUCCESS' });
});

test('lost acknowledgement, retry and restart return the same committed random answer', () => {
    queue(); const random = jest.fn(() => 18);
    repository.testHooks.afterCommit = () => { throw new Error('lost dice acknowledgement'); };
    expect(toolRequest(call, random)).toThrow('lost dice acknowledgement');
    repository.testHooks = {};
    expect(toolRequest(call, random)()).toContain('The result is: 21.');
    expect(random).toHaveBeenCalledTimes(1);
    close(); open();
    expect(toolRequest(call, random)()).toContain('The result is: 21.');
    expect(random).toHaveBeenCalledTimes(1);
    expect(readNarratorToolResults(repository.database, queued.runId)).toHaveLength(1);
    const changed = { ...call, arguments: JSON.stringify({ formula: '1d100' }) };
    expect(toolRequest(changed, random)).toThrow();
    expect(random).toHaveBeenCalledTimes(1);
});

test('rollback and invalid lease leave no acknowledged dice answer', () => {
    queue(); const random = jest.fn(() => 12);
    repository.testHooks.beforeCommit = () => { throw new Error('before dice commit'); };
    expect(toolRequest(call, random)).toThrow('before dice commit');
    repository.testHooks = {};
    expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([]);
    const original = job; job = { ...job, leaseToken: 'wrong-lease' };
    expect(toolRequest(call, random)).toThrow(expect.objectContaining({ code: 'GENERATION_JOB_LEASE_CONFLICT' }));
    expect(random).toHaveBeenCalledTimes(1);
    job = original;
    expect(toolRequest(call, random)()).toContain('The result is: 15.');
    expect(random).toHaveBeenCalledTimes(2);
});

test('verified-base corruption recovery preserves the exact acknowledged dice result', async () => {
    queue(); await maintainRecoveryBases(chats);
    const random = jest.fn(() => 17), result = toolRequest(call, random)();
    close(); fs.writeFileSync(path.join(root, 'user-state.sqlite3'), 'corrupt disposable dice database');
    recoverUserStateDatabase(directories); open();
    expect(toolRequest(call, random)()).toBe(result);
    expect(random).toHaveBeenCalledTimes(1);
    expect(repository.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
});

test('disabled first-party dice calls fail closed instead of pausing for a browser', async () => {
    configure({ rngToolD20: false, rngToolD100: false }); queue();
    const provider = { async *dispatch() { yield { type: 'tool_call', ...call }; } };
    await expect(executeNarratorJob({ repository, chats, lore, job, directories, provider, readSecret: () => 'fixture-key' }))
        .rejects.toMatchObject({ code: 'DICE_TOOL_UNAVAILABLE' });
    expect(readNarratorToolResults(repository.database, queued.runId)).toEqual([]);
});

test('invalid argument shapes consume no randomness', () => {
    queue(); const random = jest.fn(() => 10);
    for (const args of [{ formula: [] }, { who: 'x'.repeat(513) }, { dc: '15' }, []]) {
        expect(toolRequest({ ...call, arguments: JSON.stringify(args) }, random))
            .toThrow(expect.objectContaining({ code: 'INVALID_DICE_ARGUMENTS' }));
    }
    expect(random).not.toHaveBeenCalled();
});

test('comparison, legacy default, d100 default and invalid-formula fallback retain the established answer format', () => {
    expect(renderDiceToolResult({ who: 'Sera', dc: 50, formula: '1d100' }, {}, () => 40)).toContain('40 ≤ 50% → HIT');
    expect(renderDiceToolResult({ dc: 15, formula: 'd20+3' }, {}, () => 8)).toContain('Result: FAILURE');
    expect(renderDiceToolResult({}, { isLegacy: true }, () => 4)).toBe('The result of a 1d6 roll is: 4. Individual rolls: 4');
    expect(renderDiceToolResult({ dc: 30 }, { forceLte: true, defaultFormula: '1d100' }, () => 40)).toContain('40 ≤ 30% → MISS');
    expect(renderDiceToolResult({ formula: 'bad' }, { defaultFormula: '1d100' }, () => 35)).toContain('requested formula "bad" was invalid, defaulted to 1d100');
});
