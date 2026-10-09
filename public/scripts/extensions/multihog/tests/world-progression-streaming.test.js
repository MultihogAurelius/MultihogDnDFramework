import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');

describe('World Progression request transport', () => {
    it('has no browser report/inline consolidation dispatch; remaining manual consolidation is explicitly inventoried', () => {
        const streamingCalls = routerSource.match(
            /sendStateRequest\(routerSettings, [^;]+, null, \{ stream: true, debugSource: 'World Progression', callerId: '[^']+', scope: 'campaign' \}\)/g,
        ) || [];

        expect(streamingCalls).toHaveLength(1);
        expect(routerSource).not.toContain('runWorldProgressionPass');
        expect(routerSource).not.toContain("callerId: 'world-progression-report'");
        expect(routerSource).not.toContain("callerId: 'world-progression-consolidate-inline'");
        const server = readFileSync(new URL('../../../../../src/multihog/world-progression-executor.js', import.meta.url), 'utf8');
        expect(server).toContain('provider.dispatch');
        expect(server).toContain('repository.completeJob');
    });
});
