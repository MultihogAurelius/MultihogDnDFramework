import { submitLorebookTask } from "../chat-submission-service.js";
import { captureManualTask } from "./manual-task-actions.js";

export function captureLorebookTask(options = {}) {
    return captureManualTask({ label: "Lorebook Agent", submit: submitLorebookTask, ...options });
}
