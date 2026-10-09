import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const services = vi.hoisted(() => ({ run: vi.fn(), capture: vi.fn(), submit: vi.fn() }));
vi.mock('../../../multihog/manual-task-actions.js', () => ({ captureManualTask: services.capture }));
vi.mock('../../../chat-submission-service.js', () => ({ submitLorebookTask: services.submit }));
import { archiveCurrentScene } from '../../../multihog/scene-archive-client.js';

describe('first-party Scene Archiver', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        services.capture.mockReturnValue({ run: services.run });
        vi.stubGlobal('toastr', { info: vi.fn(), error: vi.fn(), success: vi.fn() });
        vi.stubGlobal('document', { dispatchEvent: vi.fn() });
        vi.stubGlobal('CustomEvent', class { constructor(type) { this.type = type; } });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('submits a captured typed hint and announces only an acknowledged committed scene', async () => {
        const result = { success: true, jobs: [{ output: { sceneArchived: true, description: 'Alliance', created: [{ id: 'EVENT:17' }] } }] };
        services.run.mockResolvedValue(result);
        expect(await archiveCurrentScene('Focus on the alliance.')).toEqual(result);
        expect(services.capture).toHaveBeenCalledWith({ submit: services.submit, label: 'Scene Archiver' });
        expect(services.run).toHaveBeenCalledWith({ mode: 'scene', instruction: 'Focus on the alliance.' });
        expect(toastr.success).toHaveBeenCalledWith('Saved scene: Alliance', 'Lorebook Agent');
        expect(document.dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'rt_lore_agent_updated' }));
    });
    it.each([{ success: false, status: 'failed' }, { success: false, detached: true }, { success: true, jobs: [] }])('does not claim a saved scene without a current committed result', async result => {
        services.run.mockResolvedValue(result);
        expect((await archiveCurrentScene()).success).toBe(false);
        expect(toastr.success).not.toHaveBeenCalled();
        expect(document.dispatchEvent).not.toHaveBeenCalled();
    });
    it('router no longer builds scene prompts or applies separate activation/file writes', () => {
        const source = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
        expect(source).toContain('archiveCurrentScene as saveSceneToLorebook');
        expect(source).not.toContain('sendStateRequest');
        expect(source).not.toContain('Generate the JSON scene save');
    });
});
