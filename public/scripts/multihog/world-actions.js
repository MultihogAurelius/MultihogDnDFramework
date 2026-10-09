import { submitWorldTask } from '../chat-submission-service.js';
import { captureManualTask } from './manual-task-actions.js';

export function captureWorldTask(options = {}) {
    const task = captureManualTask({ label: 'World Progression', submit: submitWorldTask, ...options });
    return {
        isCurrent: task.isCurrent,
        async run(intent = {}) {
            const result = await task.run(intent);
            if (!result.success) return result;
            const job = result.jobs?.find(job => job.kind === 'world-progression');
            if (job?.status !== 'succeeded' || job.output?.ok !== true
                || (['consolidate', 'source', 'skeleton'].includes(intent.mode) && job.output.mode !== intent.mode)) return { ...result, success: false,
                message: 'World Progression has no acknowledged report.' };
            return { ...result, ...job.output };
        },
    };
}
