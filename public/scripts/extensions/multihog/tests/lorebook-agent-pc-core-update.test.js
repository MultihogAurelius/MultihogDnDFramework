import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
    isPcCoreTarget,
    isAppearanceField,
    isEquipmentField,
    isSpeciesField,
    patchLabeledSection,
} from '../src/state/router-utils.js';

const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
const moduleInstrSource = readFileSync(new URL('../src/state/module-instructions.js', import.meta.url), 'utf8');

describe('isPcCoreTarget sentinel matching', () => {
    it('matches {{user}}, player, pc, user, and the linked PC name', () => {
        expect(isPcCoreTarget('{{user}}')).toBe(true);
        expect(isPcCoreTarget('player')).toBe(true);
        expect(isPcCoreTarget('PC')).toBe(true);
        expect(isPcCoreTarget('user')).toBe(true);
        expect(isPcCoreTarget('Dave Davidson', 'Dave Davidson')).toBe(true);
        expect(isPcCoreTarget('dave davidson', 'Dave Davidson')).toBe(true);
    });

    it('rejects NPC names and empty ids', () => {
        expect(isPcCoreTarget('Schwarzenegev', 'Dave Davidson')).toBe(false);
        expect(isPcCoreTarget('')).toBe(false);
        expect(isPcCoreTarget(null)).toBe(false);
        expect(isPcCoreTarget('Campaign_NPCs::3', 'Dave')).toBe(false);
    });
});

describe('PC Body/Worn Equipment bio patching', () => {
    it('replaces whitespace-before-colon headers and treats dollar sequences literally', () => {
        const result = patchLabeledSection('Species: Human\nBody : Old look\nPersonality: Stoic', 'Body', '$& is literal', { isPc: true });
        expect(result).toEqual({ ok: true, text: 'Species: Human\nBody: $& is literal\nPersonality: Stoic' });
    });
    it('patches Body in a flat PC bio string', () => {
        const bio = 'Species: Human.\nBody: Tall human with short dark hair.\nEquipment: Leather jacket.\nPersonality: Stoic.\nBackground: Ex-soldier.\n';
        const result = patchLabeledSection(bio, 'Body', 'Tall human with a fresh scar across the left cheek.', { isPc: true });
        expect(result.ok).toBe(true);
        expect(result.text).toContain('Body: Tall human with a fresh scar across the left cheek.');
        expect(result.text).toContain('Species: Human.');
        expect(result.text).toContain('Equipment: Leather jacket.');
        expect(result.text).toContain('Personality: Stoic.');
        expect(result.text).toContain('Background: Ex-soldier.');
    });

    it('patches legacy Equipment header in place without renaming it', () => {
        const bio = 'Species: Human.\nBody: Tall human with short dark hair.\nEquipment: Leather jacket.\nPersonality: Stoic.\n';
        const result = patchLabeledSection(bio, 'Worn Equipment', 'Steel breastplate and a longsword.', { isPc: true });
        expect(result.ok).toBe(true);
        expect(result.text).toContain('Equipment: Steel breastplate and a longsword.');
        expect(result.text).toContain('Body: Tall human with short dark hair.');
        expect(result.text).not.toMatch(/Worn Equipment:/);
    });

    it('appends Worn Equipment when no equipment header exists', () => {
        const bio = 'Personality: Curious.\n';
        const result = patchLabeledSection(bio, 'Worn Equipment', 'Travel cloak and staff.', { isPc: true });
        expect(result.ok).toBe(true);
        expect(result.text).toMatch(/Worn Equipment:\s*Travel cloak and staff\./);
        expect(result.text).toContain('Personality: Curious.');
    });

    it('lazily appends Body when missing', () => {
        const bio = 'Personality: Curious.\n';
        const result = patchLabeledSection(bio, 'Body', 'Elf with silver hair.', { isPc: true });
        expect(result.ok).toBe(true);
        expect(result.text).toMatch(/Body:\s*Elf with silver hair\./);
        expect(result.text).toContain('Personality: Curious.');
    });

    it('a Body update on a legacy (pre-split) entry patches the old combined header in place', () => {
        const bio = 'Appearance/Species: Tall human with short dark hair.\nPersonality: Stoic.\n';
        const result = patchLabeledSection(bio, 'Body', 'Tall human with a fresh scar across the left cheek.', { isPc: true });
        expect(result.ok).toBe(true);
        expect(result.text).toContain('Appearance/Species: Tall human with a fresh scar across the left cheek.');
        expect(result.text).not.toMatch(/\bBody:/);
    });

    it('isAppearanceField recognizes Body/legacy-Appearance aliases but not bare Species', () => {
        expect(isAppearanceField('Body')).toBe(true);
        expect(isAppearanceField('Appearance/Species')).toBe(true);
        expect(isAppearanceField('appearance')).toBe(true);
        expect(isAppearanceField('Species')).toBe(false);
        expect(isAppearanceField('Personality')).toBe(false);
    });

    it('isEquipmentField recognizes Worn Equipment/Equipment/gear/worn aliases', () => {
        expect(isEquipmentField('Equipment')).toBe(true);
        expect(isEquipmentField('Worn Equipment')).toBe(true);
        expect(isEquipmentField('gear')).toBe(true);
        expect(isEquipmentField('Worn Gear')).toBe(true);
        expect(isEquipmentField('Personality')).toBe(false);
    });

    it('isSpeciesField recognizes the standalone Species field only', () => {
        expect(isSpeciesField('Species')).toBe(true);
        expect(isSpeciesField('species')).toBe(true);
        expect(isSpeciesField('Body')).toBe(false);
        expect(isSpeciesField('Appearance/Species')).toBe(false);
    });
});

describe('server-owned PC core-update wiring', () => {
    it('routes the exact PC sentinel to the restricted player-card updater', () => {
        const core = readFileSync(new URL('../../../../../src/multihog/lorebook-core-updates.js', import.meta.url), 'utf8');
        expect(core).toContain("if (item.id === 'PC')");
        expect(core).toContain('The linked PC supports only explicit Body and Worn Equipment updates.');
        expect(routerSource).not.toContain('function applyPcCoreUpdate(');
    });

    it('appearance and equipment tools accept exactly PC, not names or macros', () => {
        const prompt = readFileSync(new URL('../../../../../src/multihog/lorebook-agent-prompt.js', import.meta.url), 'utf8');
        expect(prompt).toContain('accepts exactly "PC" for appearance/equipment, never a name or macro');
        const executor = readFileSync(new URL('../../../../../src/multihog/lorebook-agent-executor.js', import.meta.url), 'utf8');
        expect(executor).toContain("appearance: visualUpdate(");
        expect(executor).toContain("equipment: visualUpdate(");
    });

    it('uses typed equipment operations without the retired tag parser', () => {
        expect(routerSource).not.toContain('function parseBasicTags(');
        expect(readFileSync(new URL('../../../../../src/multihog/lorebook-core-updates.js', import.meta.url), 'utf8')).toContain("...(args.equipment || []).map(item => ({ ...item, field: 'Worn Equipment', pcAllowed: true }))");
    });

    it('module instructions allow PC Body/Worn Equipment updates without creating a PC lorebook entry', () => {
        expect(moduleInstrSource).toContain('[[UPDATE_APPEARANCE: {{user}} | new body text]]');
        expect(moduleInstrSource).toContain('[[UPDATE_EQUIPMENT: {{user}} | new worn gear text]]');
        expect(moduleInstrSource).toContain('never create a PC lorebook entry');
    });
});
