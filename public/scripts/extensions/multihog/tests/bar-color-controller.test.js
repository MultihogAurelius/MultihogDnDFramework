import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createBarColorController } from '../src/features/bar-color-controller.js';
import { resolveBarBackground } from '../src/features/bar-colors.js';

function fixture() {
    const value = { barColors: { 'PC:HP': { mode: 'solid', color: '#123456' }, Other: { mode: 'solid', color: '#abcdef' } } };
    const read = vi.fn(() => ({ revision: 12, value }));
    const commit = vi.fn(async values => ({ revision: 13, value: values }));
    return { controller: createBarColorController('PC:HP', { read, commit }), read, commit, value };
}

describe('explicit color picker persistence', () => {
    it('keeps edits and Cancel out of persistent or compatibility state', async () => {
        const { controller, read, commit, value } = fixture();
        controller.initial.color = '#000000';
        controller.cancel();
        expect(value.barColors['PC:HP'].color).toBe('#123456');
        expect(commit).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalledWith('global-config', { fields: ['barColors'] });
        await expect(controller.apply({ mode: 'solid', color: '#000000' })).rejects.toThrow('closed');
    });

    it('captures one final configuration and preserves unrelated colors', async () => {
        const { controller, commit, value } = fixture();
        let acknowledge;
        commit.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
        const config = { mode: 'gradient', color: '#000000', color2: '#ffffff', animateChanges: true };
        const saving = controller.apply(config);
        config.color = '#111111';
        expect(commit).toHaveBeenCalledWith({ barColors: {
            'PC:HP': { mode: 'gradient', color: '#000000', color2: '#ffffff', animateChanges: true }, Other: value.barColors.Other,
        } }, { expectedRevision: 12 });
        await expect(controller.apply({ mode: 'solid', color: '#444444' })).rejects.toThrow('saving');
        expect(value.barColors['PC:HP'].color).toBe('#123456');
        acknowledge({ revision: 13, value: commit.mock.calls[0][0] });
        await saving;
        await expect(controller.apply(undefined)).rejects.toThrow('closed');
        expect(commit).toHaveBeenCalledOnce();
    });

    it('Reset deletes only this bar override after inspection', async () => {
        const { controller, commit, value } = fixture();
        await controller.apply(undefined);
        expect(commit).toHaveBeenCalledWith({ barColors: { Other: value.barColors.Other } }, { expectedRevision: 12 });
    });

    it('does not reread or rebase after a stale or failed save', async () => {
        const { controller, commit, read, value } = fixture();
        commit.mockRejectedValueOnce(new Error('Revision conflict'));
        await expect(controller.apply({ mode: 'solid', color: '#000000' })).rejects.toThrow('Revision conflict');
        expect(value.barColors['PC:HP'].color).toBe('#123456');
        await controller.apply({ mode: 'solid', color: '#000000' });
        expect(read).toHaveBeenCalledOnce();
        expect(commit.mock.calls.map(call => call[1].expectedRevision)).toEqual([12, 12]);
    });

    it('keeps mode/checkbox/color previews free of settings writes', () => {
        const source = readFileSync(new URL('../theme-manager.js', import.meta.url), 'utf8');
        const picker = source.slice(source.indexOf('export function handleRecolor('), source.indexOf('/** Converts a CSS marker'));
        expect(picker).not.toContain('getSettings(');
        expect(picker).not.toContain('persistThemeFields(');
        expect(picker).not.toContain('setTimeout(');
        expect(picker).toContain('await controller.apply(value)');
        expect(picker).toContain("'#recolor-cancel').addEventListener('click', close)");
        expect(picker).toContain('document.removeEventListener');
    });
});

describe('shared preview/renderer color resolution', () => {
    it.each([[80, '#00ffaa'], [40, '#ffaa00'], [10, '#ff5555'], [null, '#00ffaa']])('dynamic %s resolves to %s', (pct, color) => {
        expect(resolveBarBackground({ mode: 'dynamic' }, '#123456', pct)).toBe(color);
    });
    it('preserves gradients, stock defaults and legacy string colors', () => {
        expect(resolveBarBackground({ mode: 'gradient', color: '#123456', color2: '#abcdef' }, '#fff'))
            .toBe('linear-gradient(90deg, #123456, #abcdef)');
        expect(resolveBarBackground(null, '#00ffaa', 10, 'PC:HP')).toBe('#ff5555');
        expect(resolveBarBackground(null, '#ffffff', 10, 'PC:HP')).toBe('#ffffff');
        expect(resolveBarBackground('#abcdef', '#000000')).toBe('#abcdef');
    });
});
