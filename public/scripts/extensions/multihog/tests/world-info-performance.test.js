import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

describe('Persistent Maps world-info performance guards', () => {
    it('does not open a generated Locations lorebook that is absent from the campaign scope', async () => {
        const immersion = readFileSync(new URL('../immersion.js', import.meta.url), 'utf8');
        const locationLoader = immersion.slice(
            immersion.indexOf('export async function loadAllLocationPaths'),
            immersion.indexOf('/** Return normalized Location paths'),
        );
        expect(locationLoader).toContain('isWorldInfoBookKnown(bookName, ctx)');
        expect(locationLoader).not.toContain('updateWorldInfoList');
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
        expect(router).not.toContain("fetch('/api/settings/get'");
        const archiveStart = router.indexOf('async function fetchRouterArchiveBooks');
        const archiveEnd = router.indexOf('\n}', archiveStart);
        const archive = router.slice(archiveStart, archiveEnd);
        expect(archive).toContain('fetchScopedLorebookRows()');
        expect(archive).not.toContain('getWorldInfoNamesSafe');
        expect(archive).not.toContain('updateWorldInfoList');

        expect(router).not.toContain('finalizeRouterHistorySnapshot');
        expect(router).not.toContain('updateWorldInfoList');
        expect(router).not.toContain('worldInfoCache');
    });
});
