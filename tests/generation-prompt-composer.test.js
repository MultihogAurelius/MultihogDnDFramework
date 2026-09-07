import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, test } from '@jest/globals';

import {
    composeNarratorMessages,
    composePromptContributions,
    makeRngQueue,
} from '../public/scripts/multihog/prompt-composer.js';
import { write as writeCharacterCard } from '../src/character-card-parser.js';
import { loadPromptSources } from '../src/multihog/prompt-sources.js';

function sequentialRandom() {
    let value = 0.1;
    return () => {
        value = (value + 0.17) % 1;
        return value;
    };
}

describe('first-party prompt composer', () => {
    test('orders named contributions and prepends the user-core block', () => {
        const snapshot = {
            profile: { config: { systemPrompt: 'You are the GM.' } },
            promptManager: { jailbreak: 'Stay in the scene.' },
            character: { name: 'Game Master', description: 'A patient referee.', personality: 'Dry.' },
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
            'player-character', 'npc-relations', 'memo', 'quests', 'footer-reminder', 'maps', 'lore',
        ]);

        const messages = composeNarratorMessages(snapshot, { random: sequentialRandom(), now: 1 });
        expect(messages[0].role).toBe('system');
        expect(messages[0].content).toContain('You are the GM.');
        expect(messages[0].content).toContain('A patient referee.');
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
    });

    test('freezes RNG queues so a retry replays the same dice', () => {
        const snapshot = {
            components: { 'global-config': { value: { enabled: true, rngEnabled: true, rngQueueD20: true } } },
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
                api_key: 'should-not-matter',
            },
        });
        fs.writeFileSync(path.join(root, 'characters', 'gm.png'), writeCharacterCard(png, card));
        fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({
            oai_settings: {
                prompts: [
                    { identifier: 'main', content: 'Managed Main lives here.' },
                    { identifier: 'jailbreak', content: 'End in the footer.' },
                ],
            },
            power_user: { persona_description: 'Cormac of the ford.', persona_name: 'Cormac' },
            secrets: { api_key: 'sk-live-secret' },
        }));

        const sources = loadPromptSources({
            userRoot: root,
            chat: { owner_kind: 'character', owner_external_key: 'gm.png', metadata_json: '{}' },
        });
        expect(sources).toMatchObject({
            promptManager: { main: 'Managed Main lives here.', jailbreak: 'End in the footer.' },
            persona: { name: 'Cormac', description: 'Cormac of the ford.' },
            character: {
                name: 'Game Master',
                description: 'Keeps the table honest.',
                personality: 'Even.',
                scenario: 'A riverside campaign.',
            },
        });
        expect(JSON.stringify(sources)).not.toContain('sk-live-secret');
        fs.rmSync(root, { recursive: true, force: true });
    });
});
