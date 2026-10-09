import { submitLorebookTask } from '../chat-submission-service.js';
import { captureManualTask } from './manual-task-actions.js';

/** The browser sends a hint, never narrative, a book prefix, or a parsed model result. */
export async function archiveCurrentScene(hint = '') {
    const task = captureManualTask({ submit: submitLorebookTask, label: 'Scene Archiver' });
    globalThis.toastr?.info('Saving scene...', 'Lorebook Agent');
    const result = await task.run({ mode: 'scene', instruction: hint });
    if (!result.success) return result;
    const scene = result.jobs?.find(job => job.output?.sceneArchived)?.output;
    if (!scene?.created?.length) {
        globalThis.toastr?.error('No acknowledged scene archive was returned.', 'Lorebook Agent');
        return { ...result, success: false };
    }
    document.dispatchEvent(new CustomEvent('rt_lore_agent_updated'));
    globalThis.toastr?.success('Saved scene: ' + scene.description, 'Lorebook Agent');
    return result;
}
