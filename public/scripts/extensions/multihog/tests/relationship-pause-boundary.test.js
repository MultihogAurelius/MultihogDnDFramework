import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');

describe('relationship update pause boundary', () => {
    it('never runs browser relationship rollback after committed server variant selection', () => {
        expect(source).not.toContain('export async function onGenerationEnded(');
        expect(source).not.toContain('handleRelationshipSwipeChange');
        expect(source).not.toContain('applyNarrativeRelationshipRegex');
        expect(source).not.toContain('export async function applyStateTrackerRelationshipCommands(');
        expect(source).not.toContain('applyRelationshipSwipeRollback');
    });
});
