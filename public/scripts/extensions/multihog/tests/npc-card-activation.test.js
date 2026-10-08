import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const hooks = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
const router = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');

describe('NPC card / lore activation after a newly created entry', () => {
    it('no longer injects agent-owned lore from the removed browser interceptor', () => {
        expect(hooks).not.toContain('if (isLorebookAgentRuntimeActive(settings) && !skipInjection)');
        expect(hooks).not.toContain('## ACTIVE LORE (AGENT)');
        expect(hooks).not.toContain('alreadyInjected = settings.routerNativeKeywordActivation');
        expect(hooks).not.toContain('loreInjections += `\\n## ACTIVE LORE (AGENT)\\n${agentBlock.trim()}\\n`');
    });

    it('does not keep a user-message content gate for agent-owned injection', () => {
        expect(hooks).not.toContain('composition must be read-only');
        expect(hooks).not.toContain('const agentOwned = (settings.activeRouterKeys || [])');
    });

    it('records the NPCs book on campaignBooks and persists settings after Add NPC', () => {
        const creatorStart = panel.indexOf('const createNpcFromCharCard = async');
        const creatorEnd = panel.indexOf('const minimalReviewNpcWithAI = async', creatorStart);
        const creator = panel.slice(creatorStart, creatorEnd);
        expect(creator).toContain('rememberCampaignBook(bookName, s)');
        expect(creator).toContain("await persistOwnedFieldsNow(['npcRelationshipValues'], 'NPC relationship')");
        expect(creator).toContain('scopeId: s.lorebookScopeId');
        expect(creator.indexOf('await persistLorebookScopeState()')).toBeLessThan(
            creator.indexOf("await persistOwnedFieldsNow(['npcRelationshipValues'], 'NPC relationship')"),
        );
        expect(creator).not.toContain('/world state=on');
        expect(creator).not.toContain('updateWorldInfoList');
    });

    it('uses the SQLite catalog as the authoritative full manifest source', () => {
        expect(router).toContain('const catalog = await fetchLorebookCatalog([], []);');
        expect(router).toContain('return readCampaignLoreManifest();');
        const catalog = readFileSync(new URL('../../../multihog/lore-catalog.js', import.meta.url), 'utf8');
        expect(catalog).toContain("post('/api/worldinfo/catalog', { scopeId: context.scopeId, includeScopeState: true })");
        expect(catalog).toContain("post('/api/worldinfo/entries/read', { ids })");
        expect(router).toContain('async function loadWorldInfoFresh');
        expect(router).not.toContain('worldInfoCache');
        expect(router).toContain('export function rememberCampaignBook');
        expect(router).toContain('const scopedRows = await fetchScopedLorebookRows();');
    });
});
