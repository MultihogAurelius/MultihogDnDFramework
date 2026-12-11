import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, test } from '@jest/globals';

import {
    composeNarratorMessages,
    composePromptContributions,
    makeRngQueue,
} from '../public/scripts/multihog/prompt-snapshot.js';
import { write as writeCharacterCard } from '../src/character-card-parser.js';
import { loadPromptSources } from '../src/multihog/prompt-sources.js';
import { CHAT_COMPLETION_ORDER_ID, withLegacyPromptSlots } from '../public/scripts/multihog/sillytavern-legacy-prompts.js';

function sequentialRandom() {
    let value = 0.1;
    return () => {
        value = (value + 0.17) % 1;
        return value;
    };
}

describe('first-party prompt composer', () => {
    test('shows omitted legacy prompts as disabled without changing the saved order', () => {
        const order = [
            { identifier: 'main', enabled: true },
            { identifier: 'scenario', enabled: true },
            { identifier: 'nsfw', enabled: true },
            { identifier: 'chatHistory', enabled: true },
        ];
        const display = withLegacyPromptSlots(order);
        expect(display.filter(entry => order.includes(entry))).toEqual(order);
        expect(display.filter(entry => !order.includes(entry))).toEqual([
            { identifier: 'personaDescription', enabled: false },
            { identifier: 'charDescription', enabled: false },
            { identifier: 'charPersonality', enabled: false },
            { identifier: 'enhanceDefinitions', enabled: false },
            { identifier: 'dialogueExamples', enabled: false },
        ]);
        expect(order).toHaveLength(4);
    });

    test.each(['The conductor knows what happened.', ''])('uses chat-scoped scenario context in place of card description (%j)', context => {
        const messages = composeNarratorMessages({
            managedMain: 'Narrate the campaign.',
            character: { name: 'Game Master', description: 'The card describes another setting.' },
            chat: {
                metadata: { multihogScenario: { title: 'Last Train', context } },
                messages: [{ payload: { mes: 'You wake up on the last train.' } }],
            },
        });
        expect(messages[0]).toEqual({
            role: 'system',
            content: ['Narrate the campaign.', context && `## Initial Scenario / Lore\n${context}`].filter(Boolean).join('\n\n'),
        });
        expect(messages[1]).toEqual({ role: 'assistant', content: 'You wake up on the last train.' });
    });

    test('uses saved opening text and lore as prompt context for a generated first reply', () => {
        const openingScene = 'The last train rolls into the station.';
        const context = 'The conductor knows who closed the station.';
        const instruction = 'Begin the adventure.';
        const snapshot = { mode: 'reply', instruction, chat: {
            metadata: { multihogScenario: { title: 'Last Train', openingScene, context } }, messages: [],
        } };
        const messages = composeNarratorMessages(snapshot);
        expect(messages[0]).toEqual({ role: 'system', content: `## Initial Scenario / Lore\n${openingScene}\n\n${context}` });
        expect(messages.some(message => message.role === 'assistant')).toBe(false);
        expect(messages.at(-1)).toEqual({ role: 'user', content: instruction });
        const typed = composeNarratorMessages({ chat: { ...snapshot.chat, messages: [{ payload: { is_user: true, mes: 'I hail the conductor.' } }] } });
        expect(typed[0]).toEqual(messages[0]);
        expect(typed.at(-1).content).toContain('I hail the conductor.');
    });

    test('filters old assistant choice blocks from frozen history without a browser prompt hook', () => {
        const messages = Array.from({ length: 6 }, (_, index) => ({ payload: {
            is_user: false, mes: `Reply ${index}<choices>choice-${index}</choices>`,
        } }));
        const snapshot = { components: { 'global-config': { value: { enabled: true } },
            'campaign-config': { value: { syspromptModules: { CYOA_mode: true },
            cyoaConfig: { stripOldChoicesFromPrompt: true } } } }, chat: { messages } };
        const before = JSON.stringify(snapshot);
        const history = composeNarratorMessages(snapshot).filter(message => message.role === 'assistant');
        expect(history).toHaveLength(6);
        expect(history[0].content).toBe('Reply 0');
        expect(history[1].content).toBe('Reply 1');
        expect(history[2].content).toContain('<choices>');
        expect(JSON.stringify(snapshot)).toBe(before);
        snapshot.components['campaign-config'].value.cyoaConfig.stripOldChoicesFromPrompt = false;
        expect(composeNarratorMessages(snapshot).filter(message => message.role === 'assistant')[0].content).toContain('<choices>');
    });
    test('orders named contributions and prepends the user-core block', () => {
        const snapshot = {
            profile: { config: { systemPrompt: 'You are the GM.' } },
            promptManager: { jailbreak: 'Stay in the scene.' },
            character: {
                name: 'Game Master', description: 'A patient referee.', personality: 'Deprecated personality.',
                scenario: 'Deprecated scenario.', systemPrompt: 'Deprecated card instructions.',
            },
            persona: { name: 'Cormac', description: 'A river scout.' },
            components: {
                'global-config': { value: { enabled: true, rngEnabled: false } },
                tracker: { value: {
                    currentMemo: '[TIME] Dawn [/TIME]\n[QUESTS]\nFind the ford.\n[/QUESTS]',
                    playerCharacter: { name: 'Cormac', bio: 'Scout of the ford.' },
                    npcRelationshipBars: true,
                    npcRelationshipValues: { 'NPC:1': { friendship: 20, affection: 5 } },
                } },
            },
            lore: {
                activeEntries: [
                    { id: 'NPC:1', category: 'NPC', label: 'Mira', content: 'Ferry keeper.' },
                    { id: 'LOC:2', category: 'LOCATION', label: 'Ford', content: 'Shallow crossing.' },
                ],
            },
            chat: { messages: [
                { payload: { is_user: false, mes: 'The river hisses.' } },
                { payload: { is_user: true, mes: 'I look upstream.' } },
            ] },
        };

        const { contributions } = composePromptContributions(snapshot, { random: sequentialRandom(), now: 1 });
        expect(contributions.map(item => item.kind)).toEqual([
            'managed-main', 'character', 'persona', 'jailbreak',
            'player-character', 'npc-relations', 'cyoa', 'memo', 'quests', 'footer-reminder', 'maps', 'lore',
        ]);

        const messages = composeNarratorMessages(snapshot, { random: sequentialRandom(), now: 1 });
        expect(messages[0].role).toBe('system');
        expect(messages[0].content).toContain('You are the GM.');
        expect(messages[0].content).toContain('A patient referee.');
        expect(messages[0].content).not.toContain('Deprecated');
        expect(messages[0].content).toContain('A river scout.');
        expect(messages[1]).toMatchObject({ role: 'assistant', content: 'The river hisses.' });
        expect(messages[2].content).toContain('[PLAYER_CHARACTER]');
        expect(messages[2].content).toContain('Mira: Friendship +20');
        expect(messages[2].content).toContain('TRACKER STATE 0');
        expect(messages[2].content).toContain('[TIME] Dawn [/TIME]');
        expect(messages[2].content).toContain('[QUESTS]');
        expect(messages[2].content).toContain('Find the ford.');
        expect(messages[2].content).toContain('## ACTIVE LORE (AGENT)');
        expect(messages[2].content).toContain('### CURRENT USER INPUT\nI look upstream.');
        expect(messages.at(-1)).toEqual({ role: 'system', content: 'Stay in the scene.' });

        const skipped = composeNarratorMessages({ ...snapshot, skipWIAN: true }, { random: sequentialRandom(), now: 1 });
        expect(skipped[2].content).not.toContain('Ferry keeper.');
        expect(skipped[2].content).not.toContain('Shallow crossing.');
        expect(skipped[2].content).toContain('TRACKER STATE 0');
    });

    test('freezes RNG queues so a retry replays the same dice', () => {
        const snapshot = {
            components: { 'campaign-config': { value: {} } },
            chat: { messages: [{ payload: { is_user: true, mes: 'I attack.' } }] },
        };
        const first = composePromptContributions(snapshot, { random: sequentialRandom(), now: 42 });
        expect(first.rng.d20).toHaveLength(12);
        const rngBlock = first.contributions.find(item => item.kind === 'rng').content;
        const replay = composePromptContributions({ ...snapshot, rng: first.rng }, { random: () => 0.99, now: 42 });
        expect(replay.contributions.find(item => item.kind === 'rng').content).toBe(rngBlock);
        const queue = makeRngQueue(2, true, sequentialRandom());
        expect(queue).toHaveLength(2);
        expect(queue.every(item => item.d100 >= 1 && item.d100 <= 100)).toBe(true);
        expect(makeRngQueue(2, true, sequentialRandom()).map(item => item.d100))
            .toEqual(queue.map(item => item.d100));
    });

    test.each([{ rngEnabled: false }, { rngQueueD20: false }, { diceFunctionTool: true }])(
        'does not add a noncombat queue when the campaign opts out through %j', value => {
            const { rng, contributions } = composePromptContributions({ components: { 'campaign-config': { value } } });
            expect(rng).toEqual({});
            expect(contributions.some(item => item.kind === 'rng')).toBe(false);
        },
    );

    test.each([
        ['shorter_outputs', '<output_length>', 'Keep the output length short/modest'],
        ['high_agency', '<high_agency_mode_on>', 'Keep outputs short-to moderate-length'],
        ['downtime', '<slice_of_life_mode_on>', 'Keep the pacing relaxed'],
        ['normal', '', ''],
    ])('includes the selected %s pacing instruction alongside the default RNG queue', (narrativePacing, tag, instruction) => {
        const snapshot = {
            components: { 'campaign-config': { value: { narrativePacing } } },
            promptManager: { main: 'Custom Main' },
            chat: { messages: [{ payload: { is_user: true, mes: 'Continue.' } }] },
        };
        const { contributions } = composePromptContributions(snapshot);
        const user = composeNarratorMessages({ ...snapshot, contributions }).at(-1).content;
        expect(user).toContain('[RNG_QUEUE v7.0]');
        if (tag) {
            expect(user).toContain(tag);
            expect(user).toContain(instruction);
        } else expect(contributions.some(item => item.kind === 'narrative-pacing')).toBe(false);
    });

    test('keeps CYOA and pacing in the user-core when those modules are on', () => {
        const messages = composeNarratorMessages({
            components: {
                'global-config': { value: {
                    enabled: true,
                    narrativePacing: 'high_agency',
                    syspromptModules: { CYOA_mode: true },
                    cyoaConfig: { slots: [{ type: 'narrative' }, { type: 'narrative' }] },
                } },
            },
            chat: { messages: [{ payload: { is_user: true, mes: 'What now?' } }] },
        });
        expect(messages.at(-1).content).toContain('<high_agency_mode_on>');
        expect(messages.at(-1).content).toContain('<CYOA_mode>');
        expect(messages.at(-1).content).toContain('What now?');
    });

    test('hydrates the default CYOA toggle for sparse snapshots and honors campaign overrides', () => {
        const snapshot = { chat: { messages: [{ payload: { is_user: true, mes: 'What now?' } }] }, components: {
            'global-config': { value: {} }, 'campaign-config': { value: { cyoaConfig: { useCustomPrompt: true, customPromptText: 'Present two exits.' } } },
        } };
        const value = snapshot.components['campaign-config'].value;
        expect(composeNarratorMessages(snapshot).at(-1).content).toContain('<CYOA_mode>\nPresent two exits.\n</CYOA_mode>');
        value.syspromptModules = { CYOA_mode: false };
        expect(composePromptContributions(snapshot).contributions.some(item => item.kind === 'cyoa')).toBe(false);
        snapshot.components['global-config'].value.syspromptSnippetDatabase = [
            { id: 'override', origin: 'unlocked_base', baseTag: 'CYOA_mode', scope: 'chat' },
        ];
        value.setup = { syspromptSnippetStates: { override: true } };
        expect(composePromptContributions(snapshot).contributions.some(item => item.kind === 'cyoa')).toBe(true);
        snapshot.components['global-config'].value.enabled = false;
        expect(composePromptContributions(snapshot).contributions.some(item => item.kind === 'cyoa')).toBe(false);
    });

    test('loads character cards and Prompt Manager text without secret fields', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-prompt-sources-'));
        fs.mkdirSync(path.join(root, 'characters'));
        const png = Buffer.from(
            '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
            'hex',
        );
        const card = JSON.stringify({
            data: {
                name: 'Game Master',
                description: 'Keeps the table honest.',
                personality: 'Even.',
                scenario: 'A riverside campaign.',
                mes_example: '<START>\n{{user}}: What lies ahead?\n{{char}}: A ford.',
                api_key: 'should-not-matter',
            },
        });
        fs.writeFileSync(path.join(root, 'characters', 'gm.png'), writeCharacterCard(png, card));
        const nativeSettings = {
            oai_settings: {
                prompts: [
                    { identifier: 'main', content: 'Managed Main lives here.' },
                    { identifier: 'jailbreak', content: 'End in the footer.' },
                ],
            },
            power_user: { persona_description: 'Cormac of the ford.', persona_name: 'Cormac' },
            secrets: { api_key: 'sk-live-secret' },
        };
        const database = new DatabaseSync(':memory:');
        database.exec('CREATE TABLE documents(document_type TEXT, document_key TEXT, revision INTEGER, payload TEXT)');
        database.prepare('INSERT INTO documents VALUES (?, ?, ?, ?)')
            .run('native-settings', 'current', 19, JSON.stringify(nativeSettings));
        fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
            oai_settings: { prompts: [{ identifier: 'main', content: 'STALE JSON MUST NOT WIN' }] },
        }));

        const sources = loadPromptSources({
            userRoot: root,
            database,
            chat: { owner_kind: 'character', owner_external_key: 'gm.png', metadata_json: '{}' },
        });
        expect(sources).toMatchObject({
            promptManager: { jailbreak: 'End in the footer.' },
            persona: { name: 'Cormac', description: 'Cormac of the ford.' },
            character: {
                name: 'Game Master',
                description: 'Keeps the table honest.',
                personality: 'Even.',
                scenario: 'A riverside campaign.',
            },
        });
        expect(JSON.stringify(sources)).not.toContain('sk-live-secret');
        expect(JSON.stringify(sources)).not.toContain('STALE JSON MUST NOT WIN');
        expect(sources.nativeSettingsRevision).toBe(19);
        expect(sources.managedMain).toContain('<role>');
        expect(sources.promptManager.main).toBeUndefined();
        const custom = loadPromptSources({
            userRoot: root, database, chat: {},
            components: { 'global-config': { value: { customSysprompt: true } } },
        });
        expect(custom.managedMain).toBeNull();
        expect(composePromptContributions({ ...custom, components: {
            'global-config': { value: { customSysprompt: true } },
        } }).contributions[0].content).toBe('Managed Main lives here.');
        database.prepare('UPDATE documents SET payload = ?').run(JSON.stringify({
            ...nativeSettings,
            power_user: { default_persona: 'p.png', personas: { 'p.png': 'Locked Persona' },
                persona_descriptions: { 'p.png': { description: 'Exact locked persona description.' } },
                persona_description: 'A different current persona.' },
        }));
        const locked = loadPromptSources({ userRoot: root, database, chat: { metadata: { persona: 'p.png' } } });
        expect(locked.persona).toMatchObject({ name: 'Locked Persona', description: 'Exact locked persona description.' });
        const components = {
            tracker: { value: {
                playerCharacter: { name: 'Kieran Coppervein', bio: 'A dwarven forgecleric.' },
                currentMemo: '[CHARACTER] Old Name (Cleric): 104/104 HP [/CHARACTER]',
            } },
        };
        const campaign = loadPromptSources({ userRoot: root, database, chat: { metadata: { persona: 'p.png' } }, components });
        expect(campaign.player).toEqual({ name: 'Kieran Coppervein', bio: 'A dwarven forgecleric.' });
        expect(campaign).not.toHaveProperty('persona');
        const contributions = composePromptContributions({ ...campaign, components, managedMain: 'Address {{user}} directly.' }).contributions;
        expect(contributions[0].content).toBe('Address Kieran Coppervein directly.');
        expect(contributions.filter(item => item.content.includes('A dwarven forgecleric.')).map(item => item.kind)).toEqual(['player-character']);
        expect(contributions.some(item => item.content.includes('Exact locked persona description.'))).toBe(false);
        const disabled = loadPromptSources({ userRoot: root, database, chat: { metadata: { persona: 'p.png' } },
            components: { ...components, 'global-config': { value: { enabled: false } } } });
        expect(disabled.persona).toEqual(locked.persona);

        const legacyOrder = [
            'personaDescription', 'main', 'charDescription', 'charPersonality', 'scenario',
            'enhanceDefinitions', 'dialogueExamples', 'chatHistory', 'jailbreak',
        ].map(identifier => ({ identifier, enabled: identifier !== 'charDescription' }));
        database.prepare('UPDATE documents SET payload = ?').run(JSON.stringify({
            ...nativeSettings,
            oai_settings: {
                ...nativeSettings.oai_settings,
                prompts: [
                    ...nativeSettings.oai_settings.prompts,
                    { identifier: 'enhanceDefinitions', content: 'Keep {{char}} consistent.', role: 'assistant', injection_position: 1, injection_depth: 1 },
                ],
                prompt_order: [{ character_id: String(CHAT_COMPLETION_ORDER_ID), order: legacyOrder }],
                scenario_format: 'Setting: {{scenario}}',
                new_example_chat_prompt: 'Example dialogue',
            },
        }));
        const legacy = loadPromptSources({ userRoot: root, database, chat: { owner_kind: 'character', owner_external_key: 'gm.png' } });
        const snapshot = {
            ...legacy,
            managedMain: 'Narrate.',
            components: { 'global-config': { value: { enabled: false } } },
            chat: { messages: [{ payload: { is_user: true, mes: 'I head north.' } }] },
        };
        snapshot.contributions = composePromptContributions(snapshot).contributions;
        expect(composeNarratorMessages(snapshot)).toEqual([
            { role: 'system', content: 'Cormac of the ford.' },
            { role: 'system', content: 'Narrate.' },
            { role: 'system', content: 'Even.' },
            { role: 'system', content: 'Setting: A riverside campaign.' },
            { role: 'system', content: 'Example dialogue' },
            { role: 'system', name: 'example_user', content: 'What lies ahead?' },
            { role: 'system', name: 'example_assistant', content: 'A ford.' },
            { role: 'assistant', content: 'Keep Game Master consistent.' },
            { role: 'user', content: 'I head north.' },
            { role: 'system', content: 'End in the footer.' },
        ]);
        const noPersona = composePromptContributions({ ...snapshot, persona: { ...snapshot.persona, position: 9 } }).contributions;
        expect(noPersona.some(item => item.kind === 'personaDescription')).toBe(false);
        const legacyCampaign = loadPromptSources({ userRoot: root, database, chat: { metadata: { persona: 'p.png' } }, components });
        const legacyContributions = composePromptContributions({ ...legacyCampaign, components }).contributions;
        expect(legacyContributions.filter(item => item.content.includes('A dwarven forgecleric.')).map(item => item.kind))
            .toEqual(['personaDescription']);
        database.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    test('a derived slot wins over native and profile text, including an intentional empty Main', () => {
        const snapshot = { managedMain: 'Derived rules', profile: { config: { systemPrompt: 'Profile rules' } },
            promptManager: { main: 'Native rules' } };
        expect(composePromptContributions(snapshot).contributions[0].content).toBe('Derived rules');
        expect(composePromptContributions({ ...snapshot, managedMain: '' }).contributions)
            .not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'managed-main' })]));
    });
});
