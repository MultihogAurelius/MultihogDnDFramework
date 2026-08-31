import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { sanitizeRouterState, computeUnpinnedActiveCount } from '../src/state/router-utils.js';

const routerSource = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
const panelBuilderSource = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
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
    it('exports setLorebookEntryPinned and uses it to activate on pin', () => {
        expect(routerSource).toContain('export async function setLorebookEntryPinned(id, pinned)');
        expect(routerSource).toContain('// Pin implies active');
    });

    it('getLorebookManifest exposes is_pinned and reconciles pinned into active pools', () => {
        expect(routerSource).toContain('is_pinned: pinnedSet.has(row.id)');
        expect(routerSource).toContain('for (const id of pinnedSet)');
    });

    it('applyAction silently ignores deactivate for pinned entries', () => {
        expect(routerSource).toContain('nextActive = nextActive.filter(id => !deactivate.includes(id) || pinned.has(id));');
        expect(routerSource).toContain('nextWorldActive = nextWorldActive.filter(id => !deactivate.includes(id) || pinned.has(id));');
    });

    it('budget accounting excludes the location-owned active map root', () => {
        expect(routerSource).toContain("const budgetActiveKeys = (settings.activeRouterKeys || []).filter(id => id !== activeDungeonEntryId);");
        expect(routerSource).toContain('computeUnpinnedActiveCount(budgetActiveKeys, settings.pinnedRouterKeys)');
        expect(routerSource).toContain('Active entries: ${activeCount} / ${maxActive}');
    });

    it('budget banner forbids lazy-prune-to-cap and treats keyword hits as provisional', () => {
        expect(routerSource).toContain('CONTEXT OWNERSHIP: You decide the active set');
        expect(routerSource).toContain('Do not lazy-prune to the cap and stop');
        expect(routerSource).toContain('That is the floor, not the whole job');
        expect(routerSource).toContain('keyword hits are not protected');
        expect(routerSource).toContain('${budgetLine}${curationInstruction}${overflowInstruction}');
    });

    it('Basic Mode applies deactivate-only tag passes', () => {
        expect(routerSource).toContain('basicAction.deactivate.length > 0');
        expect(routerSource).toContain('Deactivations: ${basicAction.deactivate.length}');
    });

    it('keyword auto-expire and overflow eviction skip pinned ids', () => {
        expect(routerSource).toContain('if (pinnedSet.has(id)) continue; // user-pinned entries never auto-expire');
        expect(routerSource).toContain('if (pinnedSet.has(id)) continue; // never evict user-pinned entries');
    });

    it('delete/consolidate paths strip pinnedRouterKeys', () => {
        expect(routerSource).toContain('nextPinned = nextPinned.filter(id => !removed.has(id));');
        expect(routerSource).toContain('nextPinned = nextPinned.filter(id => id !== resolved.publicId);');
        expect(routerSource).toContain('pinnedRouterKeys: nextPinned');
    });
});

describe('Lorebook Agent pin UI wiring', () => {
    it('tree entry header includes a thumbtack pin button and green status for pinned', () => {
        expect(panelBuilderSource).toContain('rt-agent-entry-pin');
        expect(panelBuilderSource).toContain('fa-thumbtack');
        expect(panelBuilderSource).toContain("? '#34a853'");
        expect(panelBuilderSource).toContain("? 'Pinned — always active'");
        expect(panelBuilderSource).toContain('setLorebookEntryPinned(item.id, nextPinned)');
    });

    it('NPC card grid includes a pin action and pinned status badge', () => {
        expect(panelBuilderSource).toContain('rt-npc-pin');
        expect(panelBuilderSource).toContain('📌 Pinned');
    });

    it('Active Lore Keys pills color pinned entries green and expose Unpin instead of Deactivate', () => {
        expect(panelRouterSource).toContain('rt-router-unpin-key');
        expect(panelRouterSource).toContain('📌 Pinned — always active');
        expect(panelRouterSource).toContain("title=\"Unpin\"");
        expect(panelRouterSource).toContain('setLorebookEntryPinned(key, false)');
        expect(panelRouterSource).toContain('rgba(52, 168, 83, 0.65)');
    });
});
