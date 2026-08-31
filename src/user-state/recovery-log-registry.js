const logs = new Map();

export function registerRecoveryLog(userRoot, log) {
    logs.set(userRoot, log);
}

export function unregisterRecoveryLog(userRoot, log) {
    if (logs.get(userRoot) === log) logs.delete(userRoot);
}

export function pruneRegisteredRecoveryLog(userRoot, sequence) {
    return logs.get(userRoot)?.pruneThrough(sequence) || null;
}

export function getRegisteredRecoveryLog(userRoot) {
    return logs.get(userRoot) || null;
}
