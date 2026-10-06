import { createManualTaskController } from './manual-task-controller.js';

/** The same foreground viewer owns manual tasks; navigation detaches UI, never cancels a queued job. */
export function createTrackerTaskController(options) {
    return createManualTaskController({ ...options, label: 'State Tracker', submitTask: value => options.session.submitTracker(value) });
}
