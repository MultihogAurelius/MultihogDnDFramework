import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const services = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read, commitGlobalValues: services.commit }));
import { createVisualPreferencesEditor } from '../../../multihog/visual-preferences.js';

describe('acknowledged visual preferences', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.read.mockReturnValue({ revision: 4, value: Object.freeze({ pollinationsModel: 'flux', portraitSkipPromptDialog: false }) });
        services.commit.mockResolvedValue({ revision: 5 });
    });

    it('writes detached owning fields at the inspected revision without optimistic settings', async () => {
        const editor = createVisualPreferencesEditor(['pollinationsModel']);
        const values = { pollinationsModel: 'zimage' };
        const pending = editor.commit(values);
        values.pollinationsModel = 'modified-later';
        expect(editor.value.pollinationsModel).toBe('flux');
        await pending;
        expect(services.commit).toHaveBeenCalledWith({ pollinationsModel: 'zimage' }, { expectedRevision: 4 });
        expect(services.read).toHaveBeenCalledWith('global-config', { fields: ['pollinationsModel'] });
    });

    it('serializes controls and advances only from acknowledged revisions', async () => {
        let acknowledge;
        services.commit.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
        const editor = createVisualPreferencesEditor(['pollinationsModel']);
        const first = editor.commit({ pollinationsModel: 'zimage' });
        const second = editor.commit({ pollinationsModel: 'flux' });
        await Promise.resolve();
        expect(services.commit).toHaveBeenCalledTimes(1);
        acknowledge({ revision: 6 });
        await first;
        await second;
        expect(services.commit.mock.calls[1]).toEqual([{ pollinationsModel: 'flux' }, { expectedRevision: 6 }]);
    });

    it('stops the queue on failure rather than rebasing onto changed configuration', async () => {
        services.commit.mockRejectedValue(new Error('Revision conflict'));
        const editor = createVisualPreferencesEditor(['pollinationsModel']);
        const first = editor.commit({ pollinationsModel: 'zimage' });
        const second = editor.commit({ pollinationsModel: 'flux' });
        await expect(first).rejects.toThrow('Revision conflict');
        await expect(second).rejects.toThrow('Revision conflict');
        expect(services.commit).toHaveBeenCalledTimes(1);
        expect(editor.value.pollinationsModel).toBe('flux');
    });

    it('submits the real-time disable pair in a single owning write', async () => {
        await createVisualPreferencesEditor(['portraitAutoGenerateSceneView', 'portraitRegenerateVisitedLocations'])
            .commit({ portraitAutoGenerateSceneView: false, portraitRegenerateVisitedLocations: false });
        expect(services.commit).toHaveBeenCalledWith({ portraitAutoGenerateSceneView: false, portraitRegenerateVisitedLocations: false }, { expectedRevision: 4 });
    });

    it('rejects unrelated fields and invalid values without a write', async () => {
        expect(() => createVisualPreferencesEditor(['currentMemo'])).toThrow();
        const editor = createVisualPreferencesEditor(['pollinationsModel', 'portraitSkipPromptDialog']);
        for (const values of [{ pollinationsModel: '' }, { portraitSkipPromptDialog: 'true' }, { currentMemo: 'bad' }, {}]) {
            await expect(editor.commit(values)).rejects.toThrow();
        }
        expect(services.commit).not.toHaveBeenCalled();
    });

    it('retires preference facade mutations, detached saves and runtime UI forcing', () => {
        const source = readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        expect(source).not.toContain('saveGlobalFields');
        expect(source).not.toContain('runtimeState');
        expect(source).not.toMatch(/s\.(pollinationsModel|portraitSkipPromptDialog|portraitAutoGenerateSceneView|portraitRegenerateVisitedLocations)\s*=(?!=)/);
        expect(source).toContain('if (result) await modelSave');
        expect(source).not.toMatch(/realtimeLocationGenerationFailed|disableRealtimeLocationGenerationAfterFailure|realtimeArrival/);
    });
});
