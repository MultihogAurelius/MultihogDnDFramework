let initialization;

function installStylesheet() {
    if (document.querySelector('link[data-first-party-multihog]')) return;
    for (const file of ['style.css', 'light-theme.css']) {
        const stylesheet = document.createElement('link');
        stylesheet.rel = 'stylesheet';
        stylesheet.href = `/scripts/extensions/multihog/${file}`;
        stylesheet.dataset.firstPartyMultihog = 'true';
        document.head.appendChild(stylesheet);
    }
}

/** Initialize Multihog explicitly as a first-party application subsystem. */
export function initFirstPartyMultihog() {
    if (initialization) return initialization;
    initialization = (async () => {
        installStylesheet();
        const module = await import('../extensions/multihog/index.js');
        await module.multihogReady;
    })();
    return initialization;
}

/** Forward server-owned turn progress to the Multihog panels once the subsystem is loaded. */
export function syncFirstPartyServerRun(run) {
    if (!initialization) return;
    void initialization
        .then(() => import('./generation-progress-view.js'))
        .then(({ syncServerGenerationProgress }) => syncServerGenerationProgress(run))
        .catch(error => console.warn('[Multihog] Server turn progress could not be applied:', error));
}

/** Captured routing and combat inputs, never the compatibility settings object. */
export async function readFirstPartyGenerationConfiguration() {
    await initFirstPartyMultihog();
    const { readGenerationConfiguration } = await import('./generation-configuration.js');
    return readGenerationConfiguration();
}

export async function readFirstPartyAgentConnection(kind) {
    await initFirstPartyMultihog();
    const { readAgentConnection } = await import('./generation-configuration.js');
    return readAgentConnection(kind);
}

/** Adopt campaign and lore revisions committed by a transactional swipe selection. */
export async function refreshFirstPartyCampaign(chatId) {
    await initFirstPartyMultihog();
    const module = await import('../extensions/multihog/index.js');
    return module.refreshCommittedCampaign(chatId);
}

/** Commit pending first-party edits before a server-owned turn snapshots profiles. */
export async function flushFirstPartyMultihogState() {
    await initFirstPartyMultihog();
    const store = await import('../extensions/multihog/src/state/sqlite-state-store.js');
    await store.flushStateSaves();
}

/** Core navigation is a UI lifecycle, separate from durable content events. */
export async function notifyFirstPartyChatOpened(identity) {
    if (!initialization) return;
    await initialization;
    const module = await import('../extensions/multihog/index.js');
    await module.openCommittedChat(Object.freeze({ chatId: identity.chatId, name: identity.name,
        revision: identity.revision, state: identity.state }));
}
