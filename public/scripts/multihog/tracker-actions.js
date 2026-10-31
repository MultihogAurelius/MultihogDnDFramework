import { submitTrackerTask } from '../chat-submission-service.js';

/** Submit a direct Tracker instruction; report only the acknowledged outcome. */
export async function sendDirectPrompt(message, options = {}) {
    const result = await runManualTracker({ mode: 'direct', instruction: String(message || ''),
        ...(options.systemPromptMode ? { systemPromptMode: options.systemPromptMode } : {}) }, options.connectionSettings);
    if (result.success) toastr[result.changed ? 'success' : 'info'](result.message, 'State Tracker');
    else if (result.status !== 'detached') toastr.error(result.message, 'State Tracker');
    return result;
}

/** UI intent and acknowledged outcome only. SQLite jobs own prompts, results and navigation affinity. */
export async function runManualTracker(options = {}, connectionSettings, target) {
    try {
        const result = await submitTrackerTask(options, connectionSettings, target);
        if (result.detached) return { ...result, success: false, status: 'detached', changed: false,
            message: 'The view changed. Any queued Tracker task remains attached to its original chat.' };
        const success = result.status === 'finalized';
        return { ...result, success, status: success ? result.changed ? 'changed' : 'unchanged' : 'cancelled',
            message: success ? result.changed ? 'State Tracker updated.' : 'State Tracker made no changes.'
                : 'Remaining State Tracker work was stopped.' };
    } catch (error) {
        return { success: false, status: 'failed', changed: false, code: error.code,
            message: error.message || 'State Tracker task failed.' };
    }
}
