import { registerPromptContribution } from './prompt-composer.js';

let initialization;

function installStylesheet() {
    if (document.querySelector('link[data-first-party-multihog]')) return;
    const stylesheet = document.createElement('link');
    stylesheet.rel = 'stylesheet';
    stylesheet.href = '/scripts/extensions/multihog/style.css';
    stylesheet.dataset.firstPartyMultihog = 'true';
    document.head.appendChild(stylesheet);
}

/** Initialize Multihog explicitly as a first-party application subsystem. */
export function initFirstPartyMultihog() {
    if (initialization) return initialization;
    initialization = (async () => {
        installStylesheet();
        const hooks = await import('../extensions/multihog/narrative-hooks.js');
        hooks.installInterceptor();
        registerPromptContribution({ id: 'multihog', order: 100, compose: hooks.runMultihogPromptContribution });
        const module = await import('../extensions/multihog/index.js');
        await module.multihogReady;
    })();
    return initialization;
}

/** Transitional typed read used while the settings UI is being split out of the legacy entry module. */
export async function getFirstPartyMultihogSettings() {
    await initFirstPartyMultihog();
    const state = await import('../extensions/multihog/state-manager.js');
    return state.getSettings();
}
