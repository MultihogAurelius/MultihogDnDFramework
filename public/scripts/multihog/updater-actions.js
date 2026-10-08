import { submitUpdaterTask } from '../chat-submission-service.js';
import { captureManualTask } from './manual-task-actions.js';

export function captureUpdaterTask(options = {}) {
    const task = captureManualTask({ label: 'Map Updater', submit: submitUpdaterTask, ...options });
    return {
        isCurrent: task.isCurrent,
        async run(intent = {}) {
            const result = await task.run(intent);
            if (!result.success) return result;
            const job = result.jobs?.find(job => job.kind === 'map-updater');
            if (job?.status !== 'succeeded' || !job.output) return { ...result, success: false, ok: false,
                message: 'Map Updater has no acknowledged result.' };
            return { ...result, ...job.output, success: job.output.ok === true, ok: job.output.ok === true };
        },
    };
}
