import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('Persistent Maps world-info performance guards', () => {
    it('reads scene locations through immutable scope without opening inferred whole books', async () => {
        const immersion = readFileSync(new URL('../immersion.js', import.meta.url), 'utf8');
        expect(immersion).toContain('await readSceneLocation(rawLocationText)');
        expect(immersion).not.toMatch(/getEffectiveRouterCampaignPrefix|loadWorldInfo|isWorldInfoBookKnown|readLorebookEntryMap/);
    });

    it('treats the database scope as authoritative instead of frontend registry state', async () => {
        const router = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
        const guardStart = router.indexOf('export async function isWorldInfoBookKnown');
        const guardEnd = router.indexOf('\n}', guardStart);
        const guard = router.slice(guardStart, guardEnd);
        expect(guard).toContain('getScopedLorebookNames()');
        expect(guard).not.toContain('getWorldInfoNames');
        expect(guard).not.toContain('campaignBooks');
    });

    it('discovers archive and manifest entries from the immutable campaign scope', () => {
        const router = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
        const catalog = readFileSync(new URL('../../../multihog/lore-catalog.js', import.meta.url), 'utf8');
        expect(catalog).toContain("post('/api/worldinfo/catalog', { scopeId: reader.scopeId, includeScopeState: true })");
        expect(router).not.toContain('scanAssistantOutputForKeywords');
        expect(router).not.toContain('fetchRouterArchiveBooks');
        expect(router).not.toContain('worldInfoCache');
        expect(router).not.toContain('updateWorldInfoList');
        expect(readFileSync(new URL('../../../../../src/multihog/lorebook-agent-context.js', import.meta.url), 'utf8')).toContain('const rows = lore.readEntries(activeIds)');
    });
});
