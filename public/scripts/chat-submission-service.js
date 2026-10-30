let submitter = null;
let trackerSubmitter = null;
let trackerStopper = null;
let evolutionController = null;
let lorebookController = null;
let updaterController = null;
let worldController = null;
let architectController = null;

export function registerArchitectTaskController(controller) {
    if (['submit', 'stop', 'isRunning', 'references'].some(key => typeof controller?.[key] !== 'function')) {
        throw new TypeError('Map Architect task and reference handlers are required.');
    }
    architectController = controller;
    return () => { if (architectController === controller) architectController = null; };
}

export function submitArchitectTask(options = {}) {
    if (!architectController) return Promise.reject(new Error('The Map Architect task controller is not ready.'));
    return architectController.submit({ options: structuredClone(options) });
}

export function requestArchitectReferences(identity) {
    if (!architectController) return Promise.reject(new Error('The Map Architect task controller is not ready.'));
    return architectController.references(structuredClone(identity));
}

export function registerWorldTaskController(controller) {
    if (typeof controller?.submit !== 'function' || typeof controller?.stop !== 'function' || typeof controller?.isRunning !== 'function') {
        throw new TypeError('World Progression submit, stop and running handlers are required.');
    }
    worldController = controller;
    return () => { if (worldController === controller) worldController = null; };
}

export function submitWorldTask(options = {}) {
    if (!worldController) return Promise.reject(new Error('The World Progression task controller is not ready.'));
    return worldController.submit({ options: structuredClone(options) });
}

export function stopWorldTask() {
    if (!worldController) return Promise.reject(new Error('The World Progression task controller is not ready.'));
    return worldController.stop();
}

export function isWorldTaskRunning() { return Boolean(worldController?.isRunning()); }

export function registerUpdaterTaskController(controller) {
    if (typeof controller?.submit !== 'function' || typeof controller?.stop !== 'function' || typeof controller?.isRunning !== 'function') {
        throw new TypeError('Map Updater submit, stop and running handlers are required.');
    }
    updaterController = controller;
    return () => { if (updaterController === controller) updaterController = null; };
}

export function submitUpdaterTask(options = {}) {
    if (!updaterController) return Promise.reject(new Error('The Map Updater task controller is not ready.'));
    return updaterController.submit({ options: structuredClone(options) });
}

export function stopUpdaterTask() {
    if (!updaterController) return Promise.reject(new Error('The Map Updater task controller is not ready.'));
    return updaterController.stop();
}

export function isUpdaterTaskRunning() { return Boolean(updaterController?.isRunning()); }

export function registerLorebookTaskController(controller) {
    if (typeof controller?.submit !== 'function' || typeof controller?.stop !== 'function' || typeof controller?.isRunning !== 'function') {
        throw new TypeError('Lorebook submit, stop and running handlers are required.');
    }
    lorebookController = controller;
    return () => { if (lorebookController === controller) lorebookController = null; };
}

export function submitLorebookTask(options = {}) {
    if (!lorebookController) return Promise.reject(new Error('The Lorebook task controller is not ready.'));
    return lorebookController.submit({ options: structuredClone(options) });
}

export function stopLorebookTask() {
    if (!lorebookController) return Promise.reject(new Error('The Lorebook task controller is not ready.'));
    return lorebookController.stop();
}

export function isLorebookTaskRunning() { return Boolean(lorebookController?.isRunning()); }

export function registerEvolutionTaskController(controller) {
    if (typeof controller?.submit !== 'function' || typeof controller?.stop !== 'function') throw new TypeError('Evolution submit and stop handlers are required.');
    evolutionController = controller;
    return () => { if (evolutionController === controller) evolutionController = null; };
}

export function submitEvolutionTask(options = {}) {
    if (!evolutionController) return Promise.reject(new Error('The Evolution task controller is not ready.'));
    return evolutionController.submit({ options: structuredClone(options) });
}

export function stopEvolutionTask() {
    if (!evolutionController) return Promise.reject(new Error('The Evolution task controller is not ready.'));
    return evolutionController.stop();
}

/** Direct first-party Tracker controller; no extension action bridge or synthetic clicks. */
export function registerTrackerTaskController({ submit, stop }) {
    if (typeof submit !== 'function' || typeof stop !== 'function') throw new TypeError('Tracker task submit and stop handlers are required.');
    trackerSubmitter = submit;
    trackerStopper = stop;
    return () => {
        if (trackerSubmitter === submit) { trackerSubmitter = null; trackerStopper = null; }
    };
}

export function submitTrackerTask(options = {}, connectionSettings, { chatId: targetChatId } = {}) {
    if (!trackerSubmitter) return Promise.reject(new Error('The Tracker task controller is not ready.'));
    return trackerSubmitter({ options: structuredClone(options), ...(targetChatId ? { targetChatId } : {}),
        connectionSettings: connectionSettings ? Object.fromEntries(
            ['connectionSource', 'connectionProfileId', 'completionPresetId', 'maxTokens']
                .filter(key => Object.hasOwn(connectionSettings, key)).map(key => [key, connectionSettings[key]])) : undefined });
}

export function stopTrackerTask() {
    if (!trackerStopper) return Promise.reject(new Error('The Tracker task controller is not ready.'));
    return trackerStopper();
}

/**
 * Registers the core chat controller.
 * @param {(request:{text:string, source:string}) => Promise<unknown>} handler
 * @returns {() => void}
 */
export function registerUserMessageSubmitter(handler) {
    if (typeof handler !== 'function') throw new TypeError('A chat submission handler is required.');
    submitter = handler;
    return () => {
        if (submitter === handler) submitter = null;
    };
}

/**
 * Submits a first-party user turn without mutating chat input DOM controls.
 * @param {string} text
 * @param {{source?:string}} [options]
 * @returns {Promise<unknown>}
 */
export async function submitUserMessage(text, { source = 'first-party' } = {}) {
    const value = String(text ?? '');
    if (!value.trim()) throw new Error('A non-empty user message is required.');
    if (!submitter) throw new Error('The chat controller is not ready.');
    return submitter({ text: value, source: String(source || 'first-party') });
}

let queuedGenerationObserver = null;
export function registerQueuedGenerationObserver(handler) {
    queuedGenerationObserver = handler;
    return () => { if (queuedGenerationObserver === handler) queuedGenerationObserver = null; };
}

/** Attach the core viewer to an already committed turn; never queue a second turn. */
export function observeQueuedGeneration(runId, chatId) {
    if (!queuedGenerationObserver) throw new Error('The generation viewer is not ready.');
    return queuedGenerationObserver({ runId, chatId });
}
