import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { transformBaseSectionContent } from '../../../multihog/prompt-sections.js';

describe('server-owned Map Architect tool only', () => {
    it('does not turn a retired settings value into text-fence prompt instructions', () => {
        const tag = 'dungeon_reality_and_hidden_mapping';
        const factory = 'Use CreateAreaMap to create a private map.';
        expect(transformBaseSectionContent(tag, factory, { mapArchitectOpener: 'text' }))
            .toBe(transformBaseSectionContent(tag, factory, {}));
        expect(transformBaseSectionContent(tag, factory, {})).not.toContain('[CREATE_AREA_MAP]');
    });
    it('contains no selectable text opener, parser, or continuation fallback', () => {
        for (const file of ['settings.html', 'renderer.js', 'index.js', 'game-systems.js', 'ui-editors.js', 'src/ui/panel/card-events.js']) {
            const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
            expect(source).not.toMatch(/mapArchitectOpener|map-architect-opener|map_architect_opener|\[CREATE_AREA_MAP\]/);
        }
        expect(existsSync(new URL('../map-architect-opener.js', import.meta.url))).toBe(false);
    });
});
