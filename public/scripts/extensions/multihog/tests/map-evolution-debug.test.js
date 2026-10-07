import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('database-owned Testing Ground history architecture', () => {
    it('has no browser snapshots, memo writes or whole-book restore', () => {
        const source = readFileSync(new URL('../map-evolution-debug.js', import.meta.url), 'utf8');
        for (const symbol of ['snapshotTestingGroundWorld', 'restoreTestingGroundWorld', 'lastTestingGroundPass',
            'persistMapEvolutionState', 'saveMemoDocument', 'runtimeState', 'getSettings', 'snapshotCampaignLocationsBook', 'restoreCampaignLocationsBook']) {
            expect(source).not.toContain(symbol);
        }
        expect(source).toContain('loadEvolutionHistory');
        expect(source).toContain('changeEvolutionHistory(action, target)');
        expect(source).toContain('historyGroupId = crypto.randomUUID()');
    });
});
