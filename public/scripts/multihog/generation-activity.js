const mapStages = {
    'tool-start': ['tool', 'Creating a map…'],
    brief: ['progress', 'Preparing the map brief…'],
    topology: ['progress', 'Designing the map layout…'],
    'topology-correction': ['progress', 'Correcting the map layout…'],
    placement: ['progress', 'Populating the map…'],
    'placement-correction': ['progress', 'Correcting map contents…'],
    reuse: ['progress', 'Using an existing map…'],
    save: ['progress', 'Saving the map…'],
    'tool-finished': ['finish', 'Map is ready.'],
    'tool-failed': ['error', 'Map creation failed.'],
};
const updaterStages = {
    'updater-review': ['progress', 'Reviewing the map against recent events…'],
    'updater-exit': ['progress', 'Checking the site the party just left…'],
    'updater-correction': ['progress', 'Correcting the proposed map changes…'],
    'updater-save': ['progress', 'Saving map updates…'],
    'revision-retry': ['error', 'A map input changed during the update. The server will retry with current state.'],
    'revision-failed': ['error', 'A map input changed during the update. The attempted changes were discarded.'],
};
const toolStages = {
    'tool-start': ['tool', 'Running…'],
    'tool-finished': ['finish', 'Finished.'],
    'tool-failed': ['error', 'Failed.'],
};

export function describeGenerationActivity(activity) {
    const [label, terminalSource, stages] = {
        'map-architect': ['Map Architect', 'map_architect', mapStages],
        'map-updater': ['Map Updater', 'map_updater', updaterStages],
        dice: ['Dice Roll', null, toolStages],
        'narrator-tool': ['Narrator Tool', null, toolStages],
    }[activity.source] || [];
    if (!stages || !Object.hasOwn(stages, activity.stage)) return null;
    const [type, content] = stages[activity.stage];
    return { source: activity.source, label, terminalSource, type, content };
}

export function latestRunningActivity(run) {
    const activity = (run.activity || []).findLast(item => (run.jobs || []).some(job =>
        job.id === item.jobId && job.status === 'running' && job.attempts === item.attempt));
    return activity ? describeGenerationActivity(activity) : null;
}
