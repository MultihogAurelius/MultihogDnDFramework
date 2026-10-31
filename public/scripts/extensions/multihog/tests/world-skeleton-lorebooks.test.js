import { getRuntimeSettings } from '../src/state/sqlite-state-store.js';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { testExtensionSettings } from './setup.js';

const settingsMarkup = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
const skeletonSource = readFileSync(new URL('../../../../../src/multihog/world-skeleton.js', import.meta.url), 'utf8');
const persistenceSource = readFileSync(new URL('../src/state/sqlite-state-store.js', import.meta.url), 'utf8');
const schemaSource = readFileSync(new URL('../../../multihog/schema-registry.js', import.meta.url), 'utf8');

describe('World Skeleton lorebook source context', () => {
    beforeEach(() => {
        for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
    });


    it('wires a dedicated per-chat lorebook selector into skeleton generation', () => {
        expect(settingsMarkup).toContain('>Skeleton Source');
        expect(settingsMarkup).not.toContain('>Atmosphere Summary');
        expect(settingsMarkup).toContain('id="rpg_world_progression_skeleton_use_lorebooks"');
        expect(settingsMarkup).toContain('id="rpg_world_progression_skeleton_lorebook_list"');
        expect(settingsMarkup).toContain('id="rpg_world_progression_skeleton_lorebook_only"');
        expect(settingsMarkup).toContain('id="rpg_world_progression_skeleton_counts"');
        expect(settingsMarkup).not.toContain('id="rpg_world_progression_skeleton_npcs"');
        expect(skeletonSource).toContain('formatSkeletonSource');
        expect(skeletonSource).toContain('MACRO-ONLY SKELETON CONTRACT (AUTHORITATIVE)');
        expect(routerSource).not.toContain('runSkeletonGeneratorAgent');
        expect(routerSource).not.toContain('promoteSkeletonEntity');
        expect(routerSource).not.toContain("'NPCS': 'NPC'");
        expect(skeletonSource).toContain('worldProgressionSkeletonLorebookFilter');
        expect(skeletonSource).toContain('LOREBOOK-ONLY MODE — OVERRIDES EXACT COUNTS');
        expect(schemaSource).toContain("'worldProgressionSkeletonAtmosphereLookback', 'worldProgressionSkeletonUseExisting'");
        expect(schemaSource).toContain("'worldProgressionSkeletonUseLorebooks', 'worldProgressionSkeletonLorebookFilter'");
        expect(schemaSource).toContain("'worldProgressionSkeletonLorebookOnly'");
        expect(persistenceSource).not.toContain("'worldProgressionSkeletonNPCs'");
    });

    it('migrates the shipped NPC skeleton prompt and scrubs retired entity-focus state', () => {
        testExtensionSettings.rpg_tracker = {
            worldProgressionSkeletonNPCs: 5,
            worldProgressionRandomizeNPCs: true,
            worldProgressionRandomSkeletonFactionCount: 4,
            worldProgressionSkeletonSystemPrompt: `## NPCS
### NPC Name
Generate exactly {factionCount} factions and {npcCount} NPCs.`,
            chatStates: {
                campaign: { worldProgressionSkeletonNPCs: 2, worldProgressionRandomizeConflicts: true },
            },
            profiles: {
                legacy: { worldProgressionSkeletonNPCs: 3, worldProgressionRandomNarrativeNPCCount: 6 },
            },
        };

        const settings = getRuntimeSettings();
        expect(settings.worldProgressionSkeletonSystemPrompt).not.toContain('## NPCS');
        expect(settings.worldProgressionSkeletonSystemPrompt).not.toContain('{npcCount}');
        expect(settings.worldProgressionSkeletonSystemPrompt).toContain('## CONFLICTS');
        expect(settings).not.toHaveProperty('worldProgressionSkeletonNPCs');
        expect(settings).not.toHaveProperty('worldProgressionRandomizeNPCs');
        expect(settings).not.toHaveProperty('worldProgressionRandomSkeletonFactionCount');
        expect(settings).not.toHaveProperty('chatStates');
        expect(settings).not.toHaveProperty('profiles');
    });

    it('keeps chat-based Skeleton Source generation free of named story entities', () => {
        const source = readFileSync(new URL('../../../../../src/multihog/world-source.js', import.meta.url), 'utf8');
        expect(source).toContain('Generalize from the setting rather than copying story entities verbatim.');
        expect(source).toContain('Do NOT name or identify player characters, party members, NPCs, factions, institutions, locations, quests, or conflicts');
        expect(source).toContain('Never turn a party member or current story participant into Skeleton Source material.');
        expect(source).toContain('Output ONLY the single-paragraph Skeleton Source.');
    });
});
