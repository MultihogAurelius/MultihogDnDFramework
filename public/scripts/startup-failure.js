/** Preserve the original failure and keep the blocking splash truthful. Never continue partial startup. */
export async function runApplicationStartup(start, { root = globalThis.document,
    report = error => console.error('[Startup] Application initialization failed:', error) } = {}) {
    try { return await start(); }
    catch (error) {
        const message = root?.querySelector('.splash-message');
        if (message) {
            message.textContent = 'Initialization failed. Check the browser console, then reload after resolving the error.';
            message.setAttribute('role', 'alert');
        }
        report(error);
        throw error;
    }
}
