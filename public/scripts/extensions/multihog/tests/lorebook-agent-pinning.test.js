import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { sanitizeRouterState, computeUnpinnedActiveCount } from '../src/state/router-utils.js';

const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
const panelBuilderSource = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
const panelRouterSource = readFileSync(new URL('../src/ui/panel/panel-router-view.js', import.meta.url), 'utf8');
const defaultsSource = readFileSync(new URL('../src/state/defaults.js', import.meta.url), 'utf8');

describe('pinnedRouterKeys sanitize + budget helper', () => {
    it('defaults pinnedRouterKeys to an empty array', () => {
        expect(defaultsSource).toContain('pinnedRouterKeys: []');
    });

    it('sanitizeRouterState keeps valid pinned ids and drops malformed ones', () => {
        const s = {
            pinnedRouterKeys: ['NPC:12', 'bad', null, 'CUSTOM_TAG:3'],
            activeRouterKeys: ['NPC:12'],
        };
        expect(sanitizeRouterState(s)).toBe(true);
        expect(s.pinnedRouterKeys).toEqual(['NPC:12', 'CUSTOM_TAG:3']);
    });

    it('sanitizeRouterState initializes pinnedRouterKeys when missing', () => {
        const s = { activeRouterKeys: [] };
        expect(sanitizeRouterState(s)).toBe(true);
        expect(s.pinnedRouterKeys).toEqual([]);
    });

    it('computeUnpinnedActiveCount excludes pinned ids from the budget', () => {
        expect(computeUnpinnedActiveCount(
            ['NPC:1', 'LOC:2', 'FAC:3'],
            ['LOC:2']
        )).toBe(2);
        expect(computeUnpinnedActiveCount(['NPC:1'], [])).toBe(1);
        expect(computeUnpinnedActiveCount(null, ['NPC:1'])).toBe(0);
        expect(computeUnpinnedActiveCount(['NPC:1', 'LOC:2'], ['NPC:1', 'LOC:2'])).toBe(0);
    });
});

describe('router.js pin enforcement', () => {
    it('has no shadow browser map transaction or unreachable whole-book entry creation path', () => {
        for (const symbol of ['applyDungeonMapCommit', 'applyActiveDungeonMapCommit', 'mapTransactionSignature',
            'createMappedChildLocationEntry', 'findMappedChildEntry', 'resolveDungeonContextByUid',
            'addLorebookEntry', 'deduplicateContent', 'DUNGEON_MAP_OPERATION_IDS_KEY', 'updateLorebookEntry',
            'deleteLorebookEntry', 'commitCompactLorebookOperations', 'snapshotLorebookScopeState', '__lorebookScopeRevision']) {
            expect(routerSource).not.toContain(symbol);
        }
    });
    it('retires the browser scope-snapshot pin helper in favor of server leaf intents', () => {
        expect(routerSource).not.toContain('setLorebookEntryPinned');
        const server = readFileSync(new URL('../../../../../src/lorebooks/repository.js', import.meta.url), 'utf8');
        expect(server).toContain('commitScopeIntent(');
        expect(server).toContain("entry.category === 'WORLD' ? 'activeWorldKeys' : 'activeRouterKeys'");
    });

    it('getLorebookManifest delegates to the read-only scope catalog', () => {
        expect(routerSource).toContain('return readCampaignLoreManifest();');
        const manifest = routerSource.slice(routerSource.indexOf('export async function getLorebookManifest()'),
            routerSource.indexOf('/** Delete a lorebook entry'));
        expect(manifest).not.toContain('persistLorebookScopeState');
        expect(manifest).not.toContain('sanitizeRouterState');
    });

    it('server commits ignore deactivate for pinned entries', () => {
        expect(readFileSync(new URL('../../../../../src/multihog/lorebook-agent-executor.js', import.meta.url), 'utf8')).toContain('map(assertKnown).filter(id => !pinned.has(id))');
    });

    it('budget accounting excludes the location-owned active map root', () => {
        expect(readFileSync(new URL('../../../../../src/multihog/lorebook-agent-context.js', import.meta.url), 'utf8')).toContain('activeIds.filter(id => !pinned.has(id) && id !== currentSite?.entryId).length');
        expect(readFileSync(new URL('../../../../../src/multihog/lorebook-agent-executor.js', import.meta.url), 'utf8')).toContain('unpinned active entries; maximum');
    });

    it('budget banner forbids lazy-prune-to-cap and treats keyword hits as provisional', () => {
        expect(defaultsSource).toContain('Do Not Lazy-Prune');
        expect(defaultsSource).toContain('deactivating only enough to hit');
        expect(readFileSync(new URL('../../../../../src/multihog/lorebook-agent-executor.js', import.meta.url), 'utf8')).toContain('keywordActivatedKeys: []');
    });

    it('retired Basic Mode fails explicitly instead of invoking a browser parser', () => {
        expect(routerSource).not.toContain('function parseBasicTags(');
        expect(readFileSync(new URL('../../../../../src/multihog/manual-lorebook-plan.js', import.meta.url), 'utf8')).toContain('LEGACY_LOREBOOK_MODE_UNSUPPORTED');
        expect(readFileSync(new URL('../../../../../src/multihog/lorebook-agent-executor.js', import.meta.url), 'utf8')).toContain('LEGACY_LOREBOOK_MODE_UNSUPPORTED');
    });

    it('has no browser keyword scanner or keyword scope-snapshot write', () => {
        expect(routerSource).not.toContain('scanAssistantOutputForKeywords');
        expect(routerSource).not.toContain('settings.lastKeywordTriggeredKeys');
    });

    it('delete/consolidate paths strip pinnedRouterKeys', () => {
        const executor = readFileSync(new URL('../../../../../src/multihog/lorebook-agent-executor.js', import.meta.url), 'utf8');
        expect(executor).toContain('...(args.delete_ids || []), ...consolidated');
        expect(executor).toContain('pinnedRouterKeys: (scope.value.pinnedRouterKeys || []).filter(id => !deleted.has(id))');
    });
});

describe('Lorebook Agent pin UI wiring', () => {
    it('tree entry header includes a thumbtack pin button and green status for pinned', () => {
        expect(panelBuilderSource).toContain('rt-agent-entry-pin');
        expect(panelBuilderSource).toContain('fa-thumbtack');
        expect(panelBuilderSource).toContain("? '#34a853'");
        expect(panelBuilderSource).toContain("? 'Pinned — always active'");
        expect(panelBuilderSource).toContain('createManifestPinAction(');
        expect(panelBuilderSource.match(/await toggleManifestPin\(pinBtn, item\)/g)).toHaveLength(2);
        expect(panelBuilderSource).not.toContain('setLorebookEntryPinned');
    });

    it('NPC card grid includes a pin action and pinned status badge', () => {
        expect(panelBuilderSource).toContain('rt-npc-pin');
        expect(panelBuilderSource).toContain('📌 Pinned');
    });

    it('Active Lore Keys pills color pinned entries green and expose Unpin instead of Deactivate', () => {
        expect(panelRouterSource).toContain('rt-router-unpin-key');
        expect(panelRouterSource).toContain('📌 Pinned — always active');
        expect(panelRouterSource).toContain("title=\"Unpin\"");
        expect(panelRouterSource).toContain("{ action: 'set-pin', id: key, pinned: false }");
        expect(panelRouterSource).not.toContain('setLorebookEntryPinned');
        expect(panelRouterSource).toContain('rgba(52, 168, 83, 0.65)');
    });
});
