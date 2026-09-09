import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');

describe('relationship update pause boundary', () => {
    it('keeps chat-regex awards on the swipe handler after the generation-ended scheduler is removed', () => {
        expect(source).not.toContain('export async function onGenerationEnded(');
        const handlerStart = source.indexOf('export async function handleRelationshipSwipeChange(');
        const handlerEnd = source.indexOf('async function applyNarrativeRelationshipRegex(');
        const handler = source.slice(handlerStart, handlerEnd);
        expect(handlerStart).toBeGreaterThanOrEqual(0);
        expect(handler).toContain('RELATIONSHIP_UPDATE_MODES.REGEX');
        expect(handler).toContain('await applyNarrativeRelationshipRegex(lastAiMsg, settings, ctx)');
    });
});
