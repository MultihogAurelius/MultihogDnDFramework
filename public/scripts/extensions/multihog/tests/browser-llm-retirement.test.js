import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isCombatMemoActive } from '../../../multihog/combat-state.js';

describe('retired browser LLM transport', () => {
    it('removes the obsolete raw/tool adapter rather than retaining a fallback', () => {
        expect(existsSync(new URL('../llm-client.js', import.meta.url))).toBe(false);
        for (const file of ['index.js', 'narrative-hooks.js', 'adventure-companion.js']) {
            const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
            expect(source).not.toContain('llm-client.js');
            expect(source).not.toContain('sendStateRequest');
            expect(source).not.toContain('sendAgentTurn');
        }
    });
    it('uses the same pure committed-memo combat predicate without transport coupling', () => {
        expect(isCombatMemoActive('[COMBAT]\nOpponent: Goblin\n[/COMBAT]')).toBe(true);
        expect(isCombatMemoActive('[TIME]\nDay 1\n[/TIME]')).toBe(false);
    });
    it('keeps Companion out of the flat settings and runtime-state facades', () => {
        const source = readFileSync(new URL('../adventure-companion.js', import.meta.url), 'utf8');
        expect(source).not.toContain('getSettings'); expect(source).not.toContain('runtimeState');
        expect(source).not.toContain('applyAdventureCompanionSnapshot');
    });
});
