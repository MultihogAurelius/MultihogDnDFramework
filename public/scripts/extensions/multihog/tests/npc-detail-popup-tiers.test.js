import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const panelBuilderSource = readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8');
const tierSource = readFileSync(new URL('../../../multihog/relationship-tier-view.js', import.meta.url), 'utf8');
const dialogSource = readFileSync(new URL('../../../multihog/npc-detail-dialog.js', import.meta.url), 'utf8');

describe('Full NPC Card popup relationship-tier helper wiring', () => {
    it('the direct tier owner exports the detailed renderer consumed by the NPC dialog', () => {
        expect(tierSource).toContain('export function renderRelTierDetailed(type, value, max)');
        expect(dialogSource).toContain("import { renderRelTierDetailed } from './relationship-tier-view.js'");
    });

    it('the dialog imports the same name it calls (no Tier/Tiers typo)', () => {
        // The destructure and both call sites must agree with index.js.
        // A prior bug renamed only the destructure to renderRelTiersDetailed,
        // which left openNpcDetailPopup throwing ReferenceError on click.
        expect(panelBuilderSource).not.toMatch(/^\s+renderRelTierDetailed,/m);
        expect(dialogSource).not.toMatch(/renderRelTiersDetailed/);
        expect(dialogSource).toContain('${renderRelTierDetailed(type, clamped, relMax)}');
        expect(dialogSource).toContain('renderTier: renderRelTierDetailed,');
        const controls = readFileSync(new URL('../../../multihog/npc-relationship-controls.js', import.meta.url), 'utf8');
        expect(controls).toContain('tier.innerHTML = renderTier(field, value, editor.max)');
    });
});
