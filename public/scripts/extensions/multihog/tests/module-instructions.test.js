import { beforeEach, describe, expect, it } from 'vitest';
import {
    buildNpcInstruction,
    buildLocInstruction,
    buildFacInstruction,
    DEFAULT_MODULES,
    FACTORY_SETTINGS_VERSION,
    computeBundledPromptsFingerprint,
    computeBundledPromptsFingerprintForSnapshot,
    buildBundledPromptsSnapshot,
    adjustPromptTimestamps,
} from '../state-manager.js';
import { testExtensionSettings } from './setup.js';
import { DEFAULT_STOCK_PROMPTS } from '../constants.js';
import { getRuntimeSettings } from '../src/state/sqlite-state-store.js';
import { hydrateRuntimeView } from '../src/state/state-hydration.js';
import { buildDefaultSettings } from '../src/state/defaults.js';
import { readFileSync } from 'node:fs';

beforeEach(() => {
    const runtime = getRuntimeSettings();
    for (const key of Object.keys(runtime)) delete runtime[key];
    hydrateRuntimeView(runtime);
});

describe('module instruction builders', () => {
    it('keeps factory instructions independent of mutable live settings', () => {
        const before = buildDefaultSettings().routerModules;
        const settings = getRuntimeSettings();
        settings.npcCoreSections = [{ name: 'PrivateCustomSection', description: 'Only in this campaign.' }];
        settings.useDdMmYyFormat = true; settings.npcRelationshipBars = true; settings.npcRelationshipMax = 999;
        expect(buildDefaultSettings().routerModules).toEqual(before);
        expect(buildNpcInstruction()).not.toContain('PrivateCustomSection');
        expect(buildLocInstruction()).not.toContain('PrivateCustomSection');
        expect(buildFacInstruction()).not.toContain('PrivateCustomSection');
        expect(buildNpcInstruction(225, 135, false, settings)).toContain('PrivateCustomSection');
        expect(buildLocInstruction(settings)).toContain('PrivateCustomSection');
        expect(buildFacInstruction(settings)).toContain('PrivateCustomSection');
        expect(buildLocInstruction(settings)).toContain('DD/MM/YYYY');
    });
    it('does not use a late-bound settings reader or dynamic factory instruction getters', () => {
        const source = readFileSync(new URL('../src/state/module-instructions.js', import.meta.url), 'utf8');
        const factory = readFileSync(new URL('../src/state/default-modules.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/settings-ref|getSettings\(/);
        expect(factory).not.toMatch(/get instruction\(/);
    });
    it('keeps CHARACTER and PARTY blocks free of biography fields', () => {
        expect(DEFAULT_STOCK_PROMPTS.character).toContain(
            'MECHANICS ONLY: Never include Identity, Background, Appearance, personality, biography, or other narrative/lore fields in [CHARACTER].',
        );
        expect(DEFAULT_STOCK_PROMPTS.party).toContain(
            'MECHANICS ONLY: Never include Identity, Background, Appearance, personality, biography, or other narrative/lore fields in [PARTY].',
        );
    });

    it('includes the multi-level SPELLS block example in the stock prompt', () => {
        expect(DEFAULT_STOCK_PROMPTS.spells).toContain('[SPELLS]');
        expect(DEFAULT_STOCK_PROMPTS.spells).toContain("Level 1 (4/4): Hunter's Mark, Longstrider, Detect Magic");
        expect(DEFAULT_STOCK_PROMPTS.spells).toContain('Level 2 (3/3): Pass Without Trace, Lesser Restoration');
        expect(DEFAULT_STOCK_PROMPTS.spells).toContain('[/SPELLS]');
    });

    it('ends the PARTY prompt with spell-slot and ability-use tracking guidance', () => {
        expect(DEFAULT_STOCK_PROMPTS.party.trim().endsWith(
            'SPELL AND ABILITY USE: track PARTY spell slots and ability use accurately.',
        )).toBe(true);
    });

    it('ends the COMBAT prompt with spell-slot and ability-use tracking guidance', () => {
        expect(DEFAULT_STOCK_PROMPTS.combat.trim().endsWith(
            'SPELL AND ABILITY USE: track COMBAT spell slots and ability use accurately.',
        )).toBe(true);
    });

    it('gives both elite combat examples concrete ability rules and usage counters', () => {
        expect(DEFAULT_STOCK_PROMPTS.combat).toContain(
            'Brutal Strike (On a Warhammer hit, deal +1d10 Bludgeoning damage and force a Fort DC 16 save or knock the target prone; 2/2)',
        );
        expect(DEFAULT_STOCK_PROMPTS.combat).toContain(
            'Dual Strike (When both a primary-hand and offhand attack hit the same target in one turn, deal +1d6 Piercing damage; 2/2)',
        );
        expect(DEFAULT_STOCK_PROMPTS.combat).not.toContain('2/2 per combat');
    });

    it('buildNpcInstruction includes CORE_FORMAT and {{user}} rules', () => {
        const text = buildNpcInstruction(225, 135, true);
        expect(text).toContain('<CORE_FORMAT — NPC only>');
        expect(text).toContain('{{user}}');
        expect(text).toContain('[CORE]');
        expect(text).toContain('COLOR MARKUP');
        expect(text).toContain('<font color=#RRGGBB>');
    });

    it('buildNpcInstruction uses overall exactly-N-words targets', () => {
        const text = buildNpcInstruction(225, 135, false);
        expect(text).toContain('total exactly 225 words');
        expect(text).toContain('total exactly 135 words');
        expect(text).toContain('Distribute freely across sections');
        expect(text).not.toContain('per each section');
        expect(text).not.toContain('Expand/extrapolate thematically');
    });

    it('buildLocInstruction and buildFacInstruction use plain CORE blocks', () => {
        expect(buildLocInstruction()).toContain('<CORE_FORMAT — LOC only>');
        expect(buildFacInstruction()).toContain('<CORE_FORMAT — FAC only>');
        expect(buildLocInstruction()).toContain('Do NOT use NPC field headers');
    });

    it('omits the CHARACTER schema when the CHARACTER module is disabled', async () => {
        const { buildModulesInstructionText } = await import('../memo-processor.js');
        const settings = {
            modules: {},
            stockPrompts: { ...DEFAULT_STOCK_PROMPTS },
        };

        const text = buildModulesInstructionText(settings);

        expect(text).not.toContain('- [CHARACTER]:');
        expect(text).not.toContain('- [ABILITIES]:');
        expect(text).not.toContain('- [INVENTORY]:');
        expect(text).not.toContain('- [SPELLS]:');
    });

    it('emits the CHARACTER schema when the CHARACTER module is enabled', async () => {
        const { buildModulesInstructionText } = await import('../memo-processor.js');
        const settings = {
            modules: { character: true },
            stockPrompts: { ...DEFAULT_STOCK_PROMPTS },
        };

        const text = buildModulesInstructionText(settings);

        expect(text).toContain('- [CHARACTER]:');
    });
});

describe('DEFAULT_MODULES lazy instructions', () => {
    it('exposes npc/loc/fac instructions via getters without hanging', () => {
        expect(DEFAULT_MODULES.npc.tag).toBe('NPC');
        expect(DEFAULT_MODULES.npc.instruction).toContain('[CORE]');
        expect(DEFAULT_MODULES.loc.instruction).toContain('LOC only');
        expect(DEFAULT_MODULES.fac.instruction).toContain('FAC only');
        expect(DEFAULT_MODULES.quest.instruction).toContain('quest');
    });

    it('JSON.stringify bakes getter instructions into plain objects', () => {
        const copy = JSON.parse(JSON.stringify(DEFAULT_MODULES));
        expect(typeof copy.npc.instruction).toBe('string');
        expect(copy.npc.instruction.length).toBeGreaterThan(50);
    });
});

describe('explicitly hydrated fresh-install defaults', () => {
    it('merges defaults and sets settingsVersion without stack overflow', () => {
        for (const key of Object.keys(testExtensionSettings)) {
            delete testExtensionSettings[key];
        }
        const s = getRuntimeSettings();
        expect(s.settingsVersion).toBe(FACTORY_SETTINGS_VERSION);
        expect(s.routerModules?.npc?.tag).toBe('NPC');
        expect(typeof s.routerModules?.npc?.instruction).toBe('string');
        expect(s.mapEvolutionIntervalHours).toBe(8);
        expect(s.mapEvolutionOnSiteIntervalHours).toBe(1);
        expect(s.mapEvolutionOnSiteIntervalMinutes).toBe(0);
        expect(s.mapEvolutionOnSitePreset).toBe('dynamic');
    });

    it('preserves current Map Evolution cadence overrides', () => {
        Object.assign(getRuntimeSettings(), {
            mapEvolutionIntervalHours: 8,
            mapEvolutionOnSiteIntervalHours: 4,
            mapEvolutionOnSiteIntervalMinutes: 15,
        });
        const settings = getRuntimeSettings();
        expect(settings.mapEvolutionIntervalHours).toBe(8);
        expect(settings.mapEvolutionOnSiteIntervalHours).toBe(4);
        expect(settings.mapEvolutionOnSiteIntervalMinutes).toBe(15);
    });

    it('validates current cadence bounds without version-dependent rewrites', () => {
        Object.assign(getRuntimeSettings(), {
            settingsVersion: 'old-version-is-not-a-migration-trigger',
            mapEvolutionIntervalHours: 999,
            mapEvolutionOnSiteIntervalHours: -3,
            mapEvolutionOnSiteIntervalMinutes: 80,
        });
        hydrateRuntimeView(getRuntimeSettings());
        const settings = getRuntimeSettings();
        expect(settings.settingsVersion).toBe(FACTORY_SETTINGS_VERSION);
        expect(settings.mapEvolutionIntervalHours).toBe(168);
        expect(settings.mapEvolutionOnSiteIntervalHours).toBe(0);
        expect(settings.mapEvolutionOnSiteIntervalMinutes).toBe(59);
    });

    it('does not rewrite user-authored prompts based on old version markers', () => {
        Object.assign(getRuntimeSettings(), {
            settingsVersion: '2026.8.49.1',
            mapEvolutionLookback: 10,
            mapEvolutionSystemPrompt: 'Keep this wrapper.\n- Leaving this site: SET_ASSET state FLEEING or REMOVE_ASSET, with detail naming the destination in prose. You cannot MOVE_ASSET to another map.\n- REMOVE_ASSET deletes the record and its causal history. Use it only for mistaken clutter or when nothing of that identity should be remembered. Never REMOVE_ASSET a departure, visit, or flight that later ticks should continue.\nEnd.',
            mapUpdaterSystemPrompt: 'REMOVE vs DESTROYED (both valid — choose by lasting occupancy)\n- Default.\n- REMOVE_ASSET is additional, not a substitute for DESTROYED. Delete the record only when narration establishes nothing map-worthy remains: body disintegrated or was hauled away and gone, mistaken/retracted asset, NPC left the site permanently, summon dismissed into nothing.',
        });
        const settings = getRuntimeSettings();
        expect(settings.mapEvolutionLookback).toBe(10);
        expect(settings.mapEvolutionSystemPrompt).toContain('Keep this wrapper.');
        expect(settings.mapEvolutionSystemPrompt).toContain('SET_ASSET state FLEEING or REMOVE_ASSET');
        expect(settings.mapUpdaterSystemPrompt).toContain('NPC left the site permanently');
    });

    it('includes implicit spell-slot and resource accounting in the State Tracker core prompt', () => {
        for (const key of Object.keys(testExtensionSettings)) {
            delete testExtensionSettings[key];
        }
        expect(getRuntimeSettings().systemPromptTemplate).toContain(
            "8. Decrement/increment resources such as spell slots if they clearly are spent or gained even if the narrator doesn't explicitly mention that a slot/resource was expended.",
        );
    });

    it('ships a compact State Tracker core prompt without blank spacer lines', () => {
        for (const key of Object.keys(testExtensionSettings)) {
            delete testExtensionSettings[key];
        }
        expect(getRuntimeSettings().systemPromptTemplate).not.toMatch(/\n[\t ]*\n/);
    });
});

describe('shipped prompt fingerprint', () => {
    it('ignores the user-selected date and clock display format', () => {
        for (const key of Object.keys(testExtensionSettings)) {
            delete testExtensionSettings[key];
        }
        const settings = getRuntimeSettings();
        settings.useDdMmYyFormat = false;
        settings.use24hTime = false;
        const fingerprint = computeBundledPromptsFingerprint();

        settings.useDdMmYyFormat = true;
        expect(computeBundledPromptsFingerprint()).toBe(fingerprint);

        settings.use24hTime = true;
        expect(computeBundledPromptsFingerprint()).toBe(fingerprint);

        const legacyCalendarSnapshot = structuredClone(buildBundledPromptsSnapshot());
        legacyCalendarSnapshot.lorebook.modules.npc.instruction = legacyCalendarSnapshot.lorebook.modules.npc.instruction
            .replace('Day 1', '01/01/2026')
            .replaceAll('Day N', 'DD/MM/YYYY');
        expect(computeBundledPromptsFingerprintForSnapshot(legacyCalendarSnapshot)).toBe(fingerprint);

        const legacyClockSnapshot = structuredClone(buildBundledPromptsSnapshot());
        legacyClockSnapshot.tracker.stockPrompts.time = legacyClockSnapshot.tracker.stockPrompts.time
            .replaceAll('HH:MM AM/PM', 'HH:MM AM/PM AM/PM AM/PM');
        expect(computeBundledPromptsFingerprintForSnapshot(legacyClockSnapshot)).toBe(fingerprint);
    });

    it('ignores live user toggles and custom CORE sections', () => {
        for (const key of Object.keys(testExtensionSettings)) {
            delete testExtensionSettings[key];
        }
        const settings = getRuntimeSettings();
        settings.npcRelationshipBars = true;
        settings.npcCoreSections = [
            { id: 'custom', name: 'CustomField', description: 'User-only section', icon: 'fa-star', color: '#fff' },
        ];
        const fingerprint = computeBundledPromptsFingerprint();

        settings.npcRelationshipBars = false;
        settings.npcCoreSections = [];
        expect(computeBundledPromptsFingerprint()).toBe(fingerprint);

        // Unbound / empty settings bag must not change the shipped fingerprint either.
        delete testExtensionSettings.rpg_tracker;
        expect(computeBundledPromptsFingerprint()).toBe(fingerprint);
    });

    it('repairs repeated AM/PM placeholders when changing time format', () => {
        const legacy = 'Current Time: HH:MM AM/PM AM/PM AM/PM, Day N';
        expect(adjustPromptTimestamps(legacy, { useDdMmYyFormat: false, use24hTime: false }))
            .toBe('Current Time: HH:MM AM/PM, Day N');
        expect(adjustPromptTimestamps(legacy, { useDdMmYyFormat: false, use24hTime: true }))
            .toBe('Current Time: HH:MM, Day N');
    });

    it('does not append a second meridiem when normalizing concrete example times', () => {
        const canonical = 'Examples: 10:42 AM, 10:44 AM, and HH:MM AM/PM.';
        const format = { useDdMmYyFormat: false, use24hTime: false };

        expect(adjustPromptTimestamps(adjustPromptTimestamps(canonical, format), format))
            .toBe(canonical);
    });
});

describe('first-party lorebook prompt state', () => {
    it('preserves explicit values without extension-version migrations', () => {
        Object.assign(getRuntimeSettings(), {
            settingsVersion: '5.5.16',
            npcMajorWords: 25,
            npcMinorWords: 15,
            routerBasicSystemPromptTemplate: 'Rules end here.\n{{example}}',
            routerModules: {
                npc: { enabled: true, tag: 'NPC', format: 'Name | Description | Keywords', instruction: 'old' },
            },
        });

        hydrateRuntimeView(getRuntimeSettings());
        const s = getRuntimeSettings();
        expect(s.settingsVersion).toBe(FACTORY_SETTINGS_VERSION);
        expect(s.routerBasicSystemPromptTemplate).toBe('Rules end here.\n{{example}}');
        expect(s.npcMajorWords).toBe(25);
        expect(s.npcMinorWords).toBe(15);
        expect(s.routerCombatProfileGuidanceBasicTemplate).toContain('COMBAT PROFILE');
        expect(s.routerAutoPassRestrictionTemplate).toContain('AUTOMATIC PASS RESTRICTION');
        expect(s.routerModules.npc.instruction).toBe('old');
        expect(s.npcWordTargetRescaleNotice).toBeUndefined();
    });

    it('includes runtime fragments in the lorebook fingerprint snapshot', () => {
        const snap = buildBundledPromptsSnapshot();
        expect(snap.lorebook.routerCombatProfileGuidanceBasicTemplate).toContain('COMBAT PROFILE');
        expect(snap.lorebook.routerRelSectionAgentTemplate).toContain('{{max}}');
        expect(snap.lorebook.routerExistingNpcNudgeTemplate).toContain('existing-NPC');
    });
});
