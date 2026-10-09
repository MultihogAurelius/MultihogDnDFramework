import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');

describe('World Progression request transport', () => {
    it('has no browser report or consolidation dispatch', () => {
        const streamingCalls = routerSource.match(
            /sendStateRequest\(routerSettings, [^;]+, null, \{ stream: true, debugSource: 'World Progression', callerId: '[^']+', scope: 'campaign' \}\)/g,
        ) || [];

        expect(streamingCalls).toHaveLength(0);
        expect(routerSource).not.toContain('runWorldProgressionPass');
        expect(routerSource).not.toContain("callerId: 'world-progression-report'");
        expect(routerSource).not.toContain("callerId: 'world-progression-consolidate-inline'");
        expect(routerSource).not.toContain('runWorldProgressionConsolidationPass');
        expect(routerSource).not.toContain('runAtmosphereGenerationPass');
        expect(routerSource).not.toContain('runSkeletonGenerationPass');
        expect(routerSource).not.toContain("callerId: 'world-skeleton-source'");
        const server = readFileSync(new URL('../../../../../src/multihog/world-progression-executor.js', import.meta.url), 'utf8');
        expect(server).toContain('requestWorldText');
        expect(server).toContain('prepareWorldConsolidation');
        expect(server).toContain('repository.completeJob');
    });
});
