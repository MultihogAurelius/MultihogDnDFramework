import { submitArchitectTask, requestArchitectReferences } from '../chat-submission-service.js';
import { getChatIdentity } from '../chat-state-client.js';
import { captureManualTask } from './manual-task-actions.js';

/** One captured view owns the dialog, reference lookup and durable creation intent. */
export function captureArchitectTask({ getIdentity = getChatIdentity, references = requestArchitectReferences, ...options } = {}) {
    const task = captureManualTask({ label: 'Map Architect', submit: submitArchitectTask, getIdentity, ...options });
    return {
        isCurrent: task.isCurrent,
        async references() {
            if (!task.isCurrent()) return null;
            const result = await references(getIdentity());
            return task.isCurrent() ? result : null;
        },
        async run(intent = {}) {
            const result = await task.run(intent);
            if (!result.success) return result;
            const job = result.jobs?.find(job => job.kind === 'map-architect');
            if (job?.status !== 'succeeded' || job.output?.ok !== true) return { ...result, success: false,
                message: 'Map Architect has no acknowledged map.' };
            const output = job.output;
            const entryId = output.entryId || output.created?.find(item => item.operationIndex === output.createdRootOperationIndex)?.id;
            if (!entryId) return { ...result, success: false, message: 'The acknowledged map identity is unavailable.' };
            return { ...result, ...output, entryId };
        },
    };
}
