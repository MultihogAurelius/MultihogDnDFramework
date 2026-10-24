import { readCampaignLoreManifest } from '../../multihog/lore-catalog.js';
import { createManualMapEditor } from '../../multihog/manual-map-editor.js';
import { isLorebookTaskRunning, stopLorebookTask } from '../../chat-submission-service.js';

export { archiveCurrentScene as saveSceneToLorebook } from '../../multihog/scene-archive-client.js';
export async function getLorebookManifest() { return readCampaignLoreManifest(); }
export function isRouterRunning() { return isLorebookTaskRunning(); }

export function stopRouterPass() {
    if (!isLorebookTaskRunning()) return Promise.resolve(false);
    const pending = stopLorebookTask();
    void pending.catch(error => console.error('[Multihog] Could not stop Lorebook task:', error));
    return pending;
}

// Only pending, unacknowledged UI intents; navigation discards their view handles.
const removals = new Map();
export async function deleteDungeonMapFromLocationEntry(id) {
    let pending;
    try {
        for (const [key, record] of removals) if (record.editor && !record.editor.isCurrent()) removals.delete(key);
        pending = removals.get(id);
        if (!pending) {
            pending = { promise: createManualMapEditor(id) };
            removals.set(id, pending);
        }
        const editor = pending.editor = await pending.promise;
        const result = await editor.detach();
        if (result.detached || !editor.isCurrent()) return { ...result, ok: false, detached: true };
        if (removals.get(id) === pending) removals.delete(id);
        if (!pending.published) {
            pending.published = true;
            document.dispatchEvent(new CustomEvent('rt_lore_agent_updated', { detail: { chatId: result.chatId, entryId: id } }));
        }
        return result;
    } catch (error) {
        if (pending && !pending.editor && removals.get(id) === pending) removals.delete(id);
        return { ok: false, code: error.code, error: error.message || 'Map removal failed.' };
    }
}
