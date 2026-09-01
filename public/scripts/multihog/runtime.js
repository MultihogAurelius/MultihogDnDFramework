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
