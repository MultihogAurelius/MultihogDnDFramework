import { describe, expect, it } from 'vitest';
import {
    clampRelationshipValue,
    relationshipBarPct,
    relPctOfMax,
    getFriendshipTier,
    getAffectionTier,
    getRelTierIntensity,
    getRelTierBadgeStyle,
    getRelTierDetailedStyle,
} from '../state-manager.js';
import { getNpcRelationshipMax, getNpcRelationshipMaxDefault } from '../src/state/relationship-math.js';
import { readFileSync } from 'node:fs';

const MAX = 100;

describe('explicit relationship authority', () => {
    it('keeps captured campaign calculations independent when interleaved', () => {
        const first = getNpcRelationshipMax({ npcRelationshipMax: 100, npcRelationshipMaxDefault: 150 });
        const second = getNpcRelationshipMax({ npcRelationshipMax: 400, npcRelationshipMaxDefault: 150 });
        expect(clampRelationshipValue(250, first)).toBe(100);
        expect(clampRelationshipValue(250, second)).toBe(250);
        expect(getFriendshipTier(100, first).label).toBe('BONDED/FAMILY');
        expect(getFriendshipTier(100, second).label).toBe('AMICABLE');
        expect(relationshipBarPct(50, first)).toBe(25);
    });

    it('uses only supplied defaults and rejects omitted or invalid scales', () => {
        expect(getNpcRelationshipMaxDefault({ npcRelationshipMaxDefault: 300 })).toBe(300);
        expect(getNpcRelationshipMax({ npcRelationshipMaxDefault: 300 })).toBe(300);
        expect(getNpcRelationshipMax({ npcRelationshipMax: 80, npcRelationshipMaxDefault: 300 })).toBe(80);
        expect(getNpcRelationshipMax({})).toBe(150);
        expect(() => getNpcRelationshipMax()).toThrow('Explicit relationship configuration');
        expect(() => getNpcRelationshipMaxDefault()).toThrow('Explicit relationship configuration');
        for (const max of [undefined, null, NaN, Infinity, 0, -1, '100']) {
            expect(() => clampRelationshipValue(50, max)).toThrow('explicit positive relationship scale');
            expect(() => getRelTierBadgeStyle('friendship', 10, max)).toThrow('explicit positive relationship scale');
        }
    });

    it('has no late-bound settings or component-store dependency', () => {
        const source = readFileSync(new URL('../src/state/relationship-math.js', import.meta.url), 'utf8');
        expect(source).not.toMatch(/\bimport\b|getSettings|settings-ref|readStateComponent/);
    });
});

describe('clampRelationshipValue', () => {
    it('clamps to ±max and rounds', () => {
        expect(clampRelationshipValue(150, MAX)).toBe(100);
        expect(clampRelationshipValue(-150, MAX)).toBe(-100);
        expect(clampRelationshipValue(12.6, MAX)).toBe(13);
        expect(clampRelationshipValue(0, MAX)).toBe(0);
    });

    it('returns 0 for non-finite input', () => {
        expect(clampRelationshipValue(NaN, MAX)).toBe(0);
        expect(clampRelationshipValue(Infinity, MAX)).toBe(0);
        expect(clampRelationshipValue('x', MAX)).toBe(0);
    });
});

describe('relationshipBarPct / relPctOfMax', () => {
    it('maps absolute value to 0–50% of bar track', () => {
        expect(relationshipBarPct(0, MAX)).toBe(0);
        expect(relationshipBarPct(MAX, MAX)).toBe(50);
        expect(relationshipBarPct(-MAX, MAX)).toBe(50);
        expect(relationshipBarPct(50, MAX)).toBe(25);
    });

    it('scales fractions of max', () => {
        expect(relPctOfMax(0.3, MAX)).toBe(30);
        expect(relPctOfMax(-0.15, MAX)).toBe(-15);
    });
});

describe('getFriendshipTier', () => {
    it('returns NEUTRAL near zero', () => {
        expect(getFriendshipTier(0, MAX).label).toBe('NEUTRAL/ACQUAINTANCE');
        expect(getFriendshipTier(2, MAX).label).toBe('NEUTRAL/ACQUAINTANCE');
    });

    it('hits hostile / bonded extremes at ±max', () => {
        expect(getFriendshipTier(-MAX, MAX).label).toBe('HOSTILE');
        expect(getFriendshipTier(MAX, MAX).label).toBe('BONDED/FAMILY');
    });

    it('maps mid-positive to FRIENDLY', () => {
        expect(getFriendshipTier(30, MAX).label).toBe('FRIENDLY');
    });
});

describe('getAffectionTier', () => {
    it('returns NEUTRAL near zero', () => {
        expect(getAffectionTier(0, MAX).label).toBe('NEUTRAL/NO AFFECTION');
    });

    it('hits revulsion / deeply in love at extremes', () => {
        expect(getAffectionTier(-MAX, MAX).label).toBe('REVULSION');
        expect(getAffectionTier(MAX, MAX).label).toBe('DEEPLY IN LOVE');
    });
});

describe('getRelTierIntensity / badge styles', () => {
    it('intensity is |value|/max', () => {
        expect(getRelTierIntensity(0, MAX)).toBe(0);
        expect(getRelTierIntensity(50, MAX)).toBe(0.5);
        expect(getRelTierIntensity(-100, MAX)).toBe(1);
    });

    it('neutral badge uses muted style', () => {
        const css = getRelTierBadgeStyle('friendship', 0, MAX);
        expect(css).toContain('--rt-text-muted');
    });

    it('positive friendship badge uses green tones', () => {
        const css = getRelTierBadgeStyle('friendship', 50, MAX);
        expect(css).toMatch(/hsl\(142/);
        expect(css).toContain('border:');
    });

    it('detailed style returns a non-empty CSS string', () => {
        const css = getRelTierDetailedStyle('affection', -40, MAX);
        expect(css.length).toBeGreaterThan(20);
        expect(css).toContain('background:');
    });
});
