import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { GenerationCoordinator } from '../src/multihog/generation-coordinator.js';
import { publicGenerationRun } from '../src/multihog/generation-event-stream.js';
import { composeNarratorMessages } from '../src/multihog/provider-dispatch.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { applyRunSnapshotToMessages } from '../public/scripts/generation-client.js';
import {
    formatToolInvocationMessage,
    groupToolNames,
    resolveToolDisplayName,
} from '../public/scripts/multihog/tool-invocation-format.js';

const SECRET = 'sk-test-secret-value';

function scriptedProvider(eventsOrFactory, capture = {}) {
    let round = 0;
    return {
        async *dispatch(request) {
            capture.requests = capture.requests || [];
            capture.requests.push(request);
            const events = typeof eventsOrFactory === 'function' ? eventsOrFactory(request, round++) : eventsOrFactory;
            for (const event of events) yield event;
        },
    };
}

describe('tool call interrupt drawers', () => {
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
        const profile = multihog.saveGenerationProfile({
            name: 'Narrator',
            provider: 'openrouter',
            config: { model: 'test/model', ...overrides.profileConfig },
            secretRefs: { apiKey: 'api_key_openrouter' },
            expectedRevision: overrides.profileRevision ?? 0,
            mutationId: overrides.profileMutationId || 'create-profile',
        });
        return chats.queueGeneration({
            chatId: chat.chatId,
            expectedRevision: chat.revision,
            loadToken: chat.loadToken,
            mutationId: overrides.mutationId || 'queue-narrator',
            userMessage: { name: 'Player', is_user: true, mes: overrides.mes || 'Demo a tool call.' },
            profileId: profile.id,
            ...overrides.queue,
        });
    }

    function readSecret(_directories, key) {
        return key === 'api_key_openrouter' ? SECRET : '';
    }

    beforeEach(() => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-call-interrupts-'));
        directories = {
            root,
            chats: path.join(root, 'chats'),
            groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'),
            worlds: path.join(root, 'worlds'),
        };
        for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
        open();
        chat = chats.createChat({
            kind: 'character',
            ownerKey: 'sera',
            name: 'Campaign',
            messages: [],
            mutationId: 'create-chat',
        });
        multihog.commitComponent({
            scope: 'campaign',
            scopeId: chat.chatId,
            component: 'campaign-config',
            expectedRevision: 0,
            mutationId: 'enable-dice-tools',
            operations: [
                { type: 'set', path: 'diceFunctionTool', value: true },
                { type: 'set', path: 'rngToolD20', value: true },
            ],
        });
    });

    afterEach(() => {
        close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test('formats SillyTavern tool invocation drawer HTML with grouped names and parsed JSON', () => {
        expect(groupToolNames(['Dice Roll (with DC)', 'Dice Roll (with DC)', 'Map Architect', 'Dice Roll (with DC)']))
            .toBe('Dice Roll (with DC) (3), Map Architect');
        expect(resolveToolDisplayName('RollTheDice', {})).toBe('Dice Roll (with DC)');
        expect(resolveToolDisplayName('RollTheDice', {
            diceTools: [{ function: { name: 'RollTheDice', parameters: { required: ['who', 'formula'] } } }],
        })).toBe('Dice Roll');
        expect(resolveToolDisplayName('RollTheDiceD100', {})).toBe('Dice Roll d100 (with DC)');
        expect(resolveToolDisplayName('CreateAreaMap', {})).toBe('Map Architect');

        const html = formatToolInvocationMessage([
            {
                id: 'call_1',
                displayName: 'Dice Roll (with DC)',
                name: 'RollTheDice',
                parameters: '{"who":"DM","formula":"1d20","dc":10}',
                result: 'DM rolls a 1d20 against DC 10.',
                error: false,
                signature: null,
                reasoning: 'Testing <dice> & rolls.',
            },
            {
                id: 'call_2',
                displayName: 'Dice Roll (with DC)',
                name: 'RollTheDice',
                parameters: '{"who":"DM","formula":"1d100","dc":35}',
                result: 'DM rolls a 1d100 against DC 35.',
                error: false,
                signature: null,
                reasoning: 'Testing <dice> & rolls.',
            },
        ]);
        expect(html).toContain('<details><summary>Tool calls: Dice Roll (with DC) (2)</summary><pre><code class="language-json">');
        expect(html).toContain('&quot;who&quot;: &quot;DM&quot;');
        expect(html).toContain('Testing &lt;dice&gt; &amp; rolls.');
    });

    test('streams and persists intermediary reasoning + tool drawer before the final assistant reply', async () => {
        const queued = queue();
        const midRunSnapshots = [];
        const coordinator = new GenerationCoordinator(multihog, {
            chats,
            lore,
            directories,
            readSecret,
            provider: scriptedProvider((request, round) => {
                if (request.purpose !== 'narrator') return [{ type: 'delta', text: 'NO_CHANGES_DETECTED' }, { type: 'done' }];
                if (round === 0) {
                    return [
                        { type: 'reasoning', text: 'I should make three parallel dice rolls.' },
                        { type: 'tool_call', id: 'call_1', name: 'RollTheDice', arguments: '{"who":"DM","for":"Skill","formula":"1d20","dc":10,"compare":"gte"}' },
                        { type: 'tool_call', id: 'call_2', name: 'RollTheDice', arguments: '{"who":"DM","for":"Loot","formula":"1d20","dc":20,"compare":"gte"}' },
                        { type: 'tool_call', id: 'call_3', name: 'RollTheDice', arguments: '{"who":"DM","for":"Event","formula":"1d100","dc":35,"compare":"lte"}' },
                        { type: 'done', finishReason: 'tool_calls' },
                    ];
                }
                // Inspect the live run snapshot right before Round 1 starts streaming.
                midRunSnapshots.push(publicGenerationRun(multihog.getGenerationRun(queued.runId)));
                return [
                    { type: 'reasoning', text: 'Summarizing the rolls.' },
                    { type: 'delta', text: 'All three rolls completed.' },
                    { type: 'done', finishReason: 'stop' },
                ];
            }),
        });

        await coordinator.waitForIdle();

        // Live snapshot exposed the intermediary + drawer before Round 1 even finished.
        expect(midRunSnapshots).toHaveLength(1);
        expect(midRunSnapshots[0].draft.payload.interruptMessages).toBeUndefined();
        expect(midRunSnapshots[0].interruptMessages).toHaveLength(2);
        expect(midRunSnapshots[0].interruptMessages[0]).toMatchObject({
            is_user: false,
            is_system: false,
            mes: '',
            extra: expect.objectContaining({
                reasoning: 'I should make three parallel dice rolls.',
                is_tool_intermediary: true,
                tool_intermediary_for: queued.assistantMessageId,
                source_run_id: queued.runId,
            }),
        });
        expect(midRunSnapshots[0].interruptMessages[1]).toMatchObject({
            name: 'SillyTavern System',
            is_system: true,
            is_user: false,
            extra: expect.objectContaining({
                isSmallSys: true,
                source_run_id: queued.runId,
            }),
        });
        expect(midRunSnapshots[0].interruptMessages[1].mes).toContain('Tool calls: Dice Roll (with DC) (3)');
        expect(midRunSnapshots[0].interruptMessages[1].extra.tool_invocations).toHaveLength(3);

        // Final committed chat_messages has [user, intermediary, toolDrawer, finalAssistant].
        const messages = chats.getChat(chat.chatId).messages;
        expect(messages).toHaveLength(4);
        expect(messages[0].is_user).toBe(true);
        expect(messages[1]).toMatchObject({
            message_id: midRunSnapshots[0].interruptMessages[0].message_id,
            is_system: false,
            mes: '',
            extra: expect.objectContaining({
                reasoning: 'I should make three parallel dice rolls.',
                is_tool_intermediary: true,
            }),
        });
        expect(messages[2]).toMatchObject({
            message_id: midRunSnapshots[0].interruptMessages[1].message_id,
            name: 'SillyTavern System',
            is_system: true,
            extra: expect.objectContaining({
                isSmallSys: true,
                api: 'openrouter',
                model: 'test/model',
            }),
        });
        expect(messages[2].extra.tool_invocations.map(item => item.displayName))
            .toEqual(['Dice Roll (with DC)', 'Dice Roll (with DC)', 'Dice Roll (with DC)']);
        expect(messages[3]).toMatchObject({
            message_id: queued.assistantMessageId,
            mes: 'All three rolls completed.',
            extra: expect.objectContaining({
                reasoning: 'Summarizing the rolls.',
            }),
        });

        // Subsequent Narrator prompts convert the drawer into OpenAI assistant(tool_calls) + tool messages, never raw HTML.
        const nextPrompt = composeNarratorMessages({
            chat: {
                messages: [
                    ...messages.map(payload => ({ id: payload.message_id, payload })),
                    { id: 'u2', payload: { is_user: true, mes: 'What next?' } },
                ],
            },
        });
        expect(nextPrompt.some(entry => String(entry.content || '').includes('<details>'))).toBe(false);
        const toolCallMsg = nextPrompt.find(entry => entry.role === 'assistant' && Array.isArray(entry.tool_calls));
        expect(toolCallMsg.tool_calls).toHaveLength(3);
        const toolResultMsgs = nextPrompt.filter(entry => entry.role === 'tool');
        expect(toolResultMsgs).toHaveLength(3);
        expect(toolResultMsgs.map(entry => entry.tool_call_id)).toEqual(['call_1', 'call_2', 'call_3']);
    });

    test('omits the intermediary assistant message when the tool round had neither text nor reasoning', async () => {
        const queued = queue();
        const coordinator = new GenerationCoordinator(multihog, {
            chats,
            lore,
            directories,
            readSecret,
            provider: scriptedProvider((request, round) => {
                if (request.purpose !== 'narrator') return [{ type: 'delta', text: 'NO_CHANGES_DETECTED' }, { type: 'done' }];
                if (round === 0) {
                    return [
                        { type: 'tool_call', id: 'call_only', name: 'RollTheDice', arguments: '{"who":"DM","for":"Check","formula":"1d20","dc":12}' },
                        { type: 'done', finishReason: 'tool_calls' },
                    ];
                }
                return [{ type: 'delta', text: 'Done.' }, { type: 'done', finishReason: 'stop' }];
            }),
        });

        await coordinator.waitForIdle();
        const messages = chats.getChat(chat.chatId).messages;
        expect(messages).toHaveLength(3);
        expect(messages[0].is_user).toBe(true);
        expect(messages[1].is_system).toBe(true);
        expect(messages[1].extra.isSmallSys).toBe(true);
        expect(messages[1].extra.tool_invocations).toHaveLength(1);
        expect(messages[2]).toMatchObject({ message_id: queued.assistantMessageId, mes: 'Done.' });
    });

    test('applyRunSnapshotToMessages inserts interrupts before the assistant message and cleans up on abort', () => {
        const messages = [{ message_id: 'u1', is_user: true, mes: 'Roll' }];
        const drawer = {
            message_id: 'd1',
            name: 'SillyTavern System',
            is_system: true,
            is_user: false,
            mes: '<details><summary>Tool calls: Dice Roll (with DC)</summary></details>',
            extra: { isSmallSys: true, tool_invocations: [{ id: 'c1', name: 'RollTheDice' }], source_run_id: 'run-1' },
        };

        // Round 0 streaming
        applyRunSnapshotToMessages(messages, {
            id: 'run-1',
            status: 'streaming',
            assistantMessageId: 'a1',
            draft: { revision: 1, payload: { name: 'GM', mes: '', extra: { reasoning: 'Thinking' } } },
        });
        expect(messages.map(m => m.message_id)).toEqual(['u1', 'a1']);

        // Round 0 tools completed, Round 1 streaming
        applyRunSnapshotToMessages(messages, {
            id: 'run-1',
            status: 'streaming',
            assistantMessageId: 'a1',
            interruptMessages: [drawer],
            draft: { revision: 2, payload: { name: 'GM', mes: 'Result:', extra: {} } },
        });
        expect(messages.map(m => m.message_id)).toEqual(['u1', 'd1', 'a1']);
        expect(messages[2].mes).toBe('Result:');

        // Aborted before finalization cleans up temporary interrupt messages
        applyRunSnapshotToMessages(messages, {
            id: 'run-1',
            status: 'aborted',
            assistantMessageId: 'a1',
            draft: null,
            assistantMessage: null,
        });
        expect(messages.map(m => m.message_id)).toEqual(['u1', 'a1']);
    });

    test('applyRunSnapshotToMessages strips stale Round-0 reasoning across multi-interrupt transition and finalization', () => {
        const messages = [{ message_id: 'u1', is_user: true, mes: 'Spawn goblins' }];
        const intermediary = {
            message_id: 'i1',
            name: 'Game Master',
            is_system: false,
            is_user: false,
            mes: 'Rolling initiative:',
            extra: {
                reasoning: 'Round 0 reasoning',
                reasoning_type: 'model',
                reasoning_duration: 6500,
                is_tool_intermediary: true,
                source_run_id: 'run-2',
            },
        };
        const drawer = {
            message_id: 'd1',
            name: 'SillyTavern System',
            is_system: true,
            is_user: false,
            mes: '<details><summary>Tool calls: Dice Roll (with DC) (4)</summary></details>',
            extra: { isSmallSys: true, tool_invocations: [{ id: 'c1', name: 'RollTheDice' }], source_run_id: 'run-2' },
        };

        // Round 0 streams initial text + reasoning under placeholder name
        applyRunSnapshotToMessages(messages, {
            id: 'run-2',
            status: 'streaming',
            assistantMessageId: 'a1',
            draft: {
                revision: 1,
                payload: {
                    name: 'Game Master',
                    mes: 'Rolling initiative:',
                    extra: {
                        reasoning: 'Round 0 reasoning',
                        reasoning_type: 'model',
                        reasoning_duration: 6500,
                    },
                },
            },
        });
        expect(messages[1].extra.reasoning).toBe('Round 0 reasoning');

        // Round 0 tools finish -> two interrupts added, Round 1 starts with empty extra
        applyRunSnapshotToMessages(messages, {
            id: 'run-2',
            status: 'streaming',
            assistantMessageId: 'a1',
            interruptMessages: [intermediary, drawer],
            draft: { revision: 2, payload: { name: 'Game Master', mes: 'Initiative order:', extra: {} } },
        });
        expect(messages.map(m => m.message_id)).toEqual(['u1', 'i1', 'd1', 'a1']);
        expect(messages[1].extra).toMatchObject({ reasoning: 'Round 0 reasoning', is_tool_intermediary: true });
        expect(messages[2]).toMatchObject({ name: 'SillyTavern System', is_system: true });
        expect(messages[2].extra.isSmallSys).toBe(true);
        expect(messages[3].mes).toBe('Initiative order:');
        expect(messages[3].extra.reasoning).toBeUndefined();
        expect(messages[3].extra.reasoning_duration).toBeUndefined();
        expect(messages[3].extra.reasoning_type).toBeUndefined();

        // Finalization with Round 1 reply retains only Round 1 metadata
        applyRunSnapshotToMessages(messages, {
            id: 'run-2',
            status: 'finalized',
            assistantMessageId: 'a1',
            selectedVariantId: 'v1',
            interruptMessages: [intermediary, drawer],
            assistantMessage: {
                payload: {
                    name: 'Game Master',
                    is_user: false,
                    is_system: false,
                    mes: 'Initiative order: Goblin #2 goes first.',
                    extra: { reasoning: 'Round 1 reasoning', reasoning_duration: 760 },
                },
            },
        });
        expect(messages[3].extra.reasoning).toBe('Round 1 reasoning');
        expect(messages[3].extra.reasoning_duration).toBe(760);
        expect(messages[3].extra.streaming).toBe(false);
    });

    test('script.js moves assistantDom mesid to post-splice index before inserting multiple interrupts and syncs speaker name', () => {
        const scriptSource = fs.readFileSync(new URL('../public/script.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
        const snapshotStart = scriptSource.indexOf('onSnapshot(run, { renderMessage }) {');
        const snapshotEnd = scriptSource.indexOf('onActionError(error)', snapshotStart);
        const snapshotBody = scriptSource.slice(snapshotStart, snapshotEnd);

        expect(snapshotBody).toContain('const assistantDom = previousIndex >= 0 ? chatElement.find(`.mes[mesid="${previousIndex}"]`).first() : $();');
        expect(snapshotBody).toContain("assistantDom.attr('mesid', index);");
        expect(snapshotBody).toContain('addOneMessage(chatEntry, { insertBefore: index, forceId: addedIndex, scroll: false, showSwipes: false });');
        expect(snapshotBody).not.toContain('insertBefore: previousIndex');
        expect(snapshotBody.indexOf("assistantDom.attr('mesid', index);"))
            .toBeLessThan(snapshotBody.indexOf('for (const added of addedInterrupts)'));
        expect(snapshotBody).toContain('if (assistantDom.length) {\n                    assistantDom.find(\'.mes_text\').empty();');

        const addStart = scriptSource.indexOf('export function addOneMessage(');
        const addEnd = scriptSource.indexOf('export function updateMessageElement(', addStart);
        const addBody = scriptSource.slice(addStart, addEnd);
        expect(addBody).toContain('chatElement.find(`.mes[mesid="${insertBefore}"]`).first()');
        expect(addBody).toContain('chatElement.find(`.mes[mesid="${insertAfter}"]`).first()');

        const updateStart = scriptSource.indexOf('export function updateMessageBlock(');
        const updateEnd = scriptSource.indexOf('export function ensureMessageMediaIsArray(', updateStart);
        const updateBody = scriptSource.slice(updateStart, updateEnd);
        expect(updateBody).toContain("if (message?.name && messageElement.attr('ch_name') !== message.name)");
        expect(updateBody).toContain("messageElement.attr('ch_name', message.name);");
        expect(updateBody).toContain("messageElement.find('.ch_name .name_text').text(message.name);");
    });
});
