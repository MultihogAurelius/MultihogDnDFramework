import { describe, expect, it } from 'vitest';
import { protectCoreBlock } from '../src/state/lorebook-protected-content.js';

describe('shared generic lore rewrite protection', () => {
    const core = '[CORE]\nIdentity costs $& and $1.\n[/CORE]';
    const map = '[MAP]\n{"marker":"$&"}\n[/MAP]';
    it('retains original protected bytes when a model omits them', () => {
        expect(protectCoreBlock(`${core}\nOld story\n${map}`, 'New story')).toBe(`${core}\nNew story\n\n${map}`);
    });
    it('does not leave duplicate model-supplied identity or map blocks behind', () => {
        const result = protectCoreBlock(`${core}\n${map}`, '[CORE]Bad[/CORE][CORE]Bad2[/CORE]\nStory\n[MAP]Bad[/MAP][MAP]Bad2[/MAP]');
        expect(result).toBe(`${core}\nStory\n${map}`);
    });
    it('preserves all original blocks without treating dollar sequences as replacement syntax', () => {
        const second = '[CORE]Second original block[/CORE]';
        const result = protectCoreBlock(`${core}\n${second}`, '[CORE]Model replacement[/CORE]');
        expect(result).toBe(`${core}\n${second}`);
    });
    it('leaves ordinary lore unchanged when no protected blocks existed', () => {
        expect(protectCoreBlock('Old story', 'New story')).toBe('New story');
    });
});
