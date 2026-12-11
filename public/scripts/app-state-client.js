import { csrfFetch, readCsrfError } from './multihog/csrf-request.js';

class AppStateDatabaseError extends Error {}

function sessionTokenError(details) {
    return new Error('Session token expired — please refresh the page', { cause: new Error(details) });
}

export function notifyAppStateInspectionFailure(error, toast, t) {
    const title = error instanceof AppStateDatabaseError ? t`Application database recovery required` : t`Error`;
    toast(error.message, title, { timeOut: 0, extendedTimeOut: 0 });
}

export class AppStateClient {
    #headers = null;
    #refreshToken;
    #healthy = false;
    #nativeLoaded = false;
    #multihogLoaded = false;
    #pendingWrites = 0;
    #failed = false;
    #failedMutationId = null;
    #banner = null;
    #chatGuard = null;
    #transitionDestination = null;
    #transitionBefore = null;
    #startupReadyListeners = new Set();

    async initialize(headersProvider, { refreshToken } = {}) {
        this.#headers = headersProvider;
        this.#refreshToken = refreshToken;
        const status = await this.#inspectDatabase();
        if (status.healthy === false) {
            this.#failed = true;
            const error = new AppStateDatabaseError(status.error || 'The application database is unavailable.');
            this.#renderStatus(`Database unavailable: ${error.message}`, 'error');
            await this.#renderRecovery(status);
            throw error;
        }
        this.#healthy = true;
        this.#renderStatus('Database connected; finishing startup…', 'pending');
        window.addEventListener('beforeunload', event => {
            if (this.#pendingWrites > 0 || this.#failed) {
                event.preventDefault();
                event.returnValue = '';
            }
        });
    }

    async #inspectDatabase() {
        let response;
        try {
            response = await csrfFetch('/api/app-state/status', {
                cache: 'no-store', json: false, getHeaders: () => ({}), refreshToken: this.#refreshToken,
            });
        } catch (error) {
            throw new Error('Unable to reach the application server. Please refresh the page.', { cause: error });
        }

        const csrfError = await readCsrfError(response);
        if (csrfError) throw sessionTokenError(csrfError);
        if (response.status === 401 || response.status === 403) {
            throw new Error(`Your session could not be verified (HTTP ${response.status}). Please refresh the page.`);
        }

        const status = await response.json().catch(() => null);
        if (response.ok && typeof status?.healthy === 'boolean') return status;
        if (response.status >= 500 && status?.code === 'APP_STATE_INSPECTION_FAILED') {
            return { healthy: false, error: status.error };
        }
        throw new Error(`Unable to inspect the application database (HTTP ${response.status}). Please refresh the page.`);
    }

    get writable() { return this.#healthy && this.#nativeLoaded && this.#multihogLoaded && !this.#failed; }
    get startupReady() { return this.#healthy && this.#nativeLoaded && this.#multihogLoaded; }

    markNativeLoaded() {
        this.#nativeLoaded = true;
        this.#renderReadyState();
        this.#notifyStartupReady();
    }

    markMultihogLoaded() {
        this.#multihogLoaded = true;
        this.#renderReadyState();
        this.#notifyStartupReady();
    }

    onStartupReady(listener) {
        if (typeof listener !== 'function') throw new TypeError('Startup-ready listener must be a function.');
        if (this.startupReady && !this.#failed) {
            this.#queueStartupReadyListener(listener);
            return () => {};
        }
        this.#startupReadyListeners.add(listener);
        return () => this.#startupReadyListeners.delete(listener);
    }

    registerChatChangeGuard(guard) { this.#chatGuard = guard; }

    async guardChatChange(destinationId) {
        if (!this.#chatGuard) return;
        const destination = destinationId == null ? '' : String(destinationId);
        if (this.#transitionDestination === destination) return this.#transitionBefore;
        if (this.#transitionBefore) await this.completeChatChange(this.#transitionDestination);
        this.#transitionDestination = destination;
        this.#transitionBefore = Promise.resolve(this.#chatGuard.before?.(destination)).catch(error => {
            this.#transitionDestination = null;
            this.#transitionBefore = null;
            throw error;
        });
        return this.#transitionBefore;
    }

    async completeChatChange(destinationId) {
        if (!this.#chatGuard || this.#transitionDestination === null) return;
        const destination = destinationId == null ? this.#transitionDestination : String(destinationId);
        await this.#transitionBefore;
        try { await this.#chatGuard.after?.(destination); } finally { this.#transitionDestination = null; this.#transitionBefore = null; }
    }

    beginWrite({ mutationId } = {}) {
        const exactRetry = this.startupReady && this.#failed && typeof mutationId === 'string' && mutationId === this.#failedMutationId;
        if (!this.writable && !exactRetry) throw new Error('Writes are blocked until database startup is complete.');
        this.#pendingWrites++;
        this.#renderStatus(`Saving ${this.#pendingWrites} change${this.#pendingWrites === 1 ? '' : 's'}…`, 'pending');
    }

    finishWrite({ mutationId } = {}) {
        this.#pendingWrites = Math.max(0, this.#pendingWrites - 1);
        if (typeof mutationId === 'string' && mutationId === this.#failedMutationId) {
            this.#failed = false;
            this.#failedMutationId = null;
        }
        if (this.#pendingWrites === 0) this.#renderReadyState();
    }

    failWrite(error, options = {}) {
        this.#pendingWrites = Math.max(0, this.#pendingWrites - 1);
        this.blockWrites(error, options);
    }

    /** Fail closed on a committed-state conflict discovered without attempting a write. */
    blockWrites(error, { mutationId } = {}) {
        this.#failed = true;
        this.#failedMutationId = typeof mutationId === 'string' && mutationId ? mutationId : null;
        this.#renderStatus(`Save failed: ${error.message}`, 'error');
    }

    clearWriteFailure() { this.#failed = false; this.#failedMutationId = null; this.#renderReadyState(); }

    async post(url, body, options = {}) {
        return fetch(url, {
            method: 'POST', headers: this.#headers?.() || { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), cache: 'no-cache', credentials: 'same-origin', keepalive: Boolean(options.keepalive),
        });
    }

    async #postRecovery(url, body) {
        const response = await csrfFetch(url, {
            method: 'POST', getHeaders: this.#headers ?? (() => ({})), refreshToken: this.#refreshToken,
            body: JSON.stringify(body), cache: 'no-store',
        });
        const csrfError = await readCsrfError(response);
        if (csrfError) throw sessionTokenError(csrfError);
        if (!response.ok) {
            const result = await response.json().catch(() => null);
            throw new Error(result?.error || `Recovery request failed (HTTP ${response.status}).`);
        }
        return response.json();
    }

    #renderReadyState() {
        if (this.#failed || this.#pendingWrites > 0) return;
        if (!this.startupReady) return this.#renderStatus('Database connected; finishing startup…', 'pending');
        if (this.#banner) this.#banner.hidden = true;
    }

    #notifyStartupReady() {
        if (!this.startupReady || this.#failed || this.#startupReadyListeners.size === 0) return;
        const listeners = [...this.#startupReadyListeners];
        this.#startupReadyListeners.clear();
        for (const listener of listeners) this.#queueStartupReadyListener(listener);
    }

    #queueStartupReadyListener(listener) {
        queueMicrotask(() => {
            try {
                Promise.resolve(listener()).catch(error => console.error('Application startup-ready listener failed:', error));
            } catch (error) {
                console.error('Application startup-ready listener failed:', error);
            }
        });
    }

    #renderStatus(message, state) {
        if (!this.#banner) {
            this.#banner = document.createElement('div');
            this.#banner.id = 'app_state_status';
            this.#banner.setAttribute('role', 'status');
            Object.assign(this.#banner.style, {
                position: 'fixed', right: '12px', bottom: '12px', zIndex: '100000',
                maxWidth: 'min(520px, calc(100vw - 24px))', padding: '9px 13px', borderRadius: '8px',
                color: '#fff', font: '13px/1.35 sans-serif', boxShadow: '0 3px 14px #0008',
            });
            document.body.append(this.#banner);
        }
        const colors = { error: '#9d2424', pending: '#315f88' };
        this.#banner.style.background = colors[state] || colors.pending;
        this.#banner.dataset.state = state;
        this.#banner.textContent = message;
        this.#banner.hidden = false;
    }

    async #renderRecovery(status) {
        const overlay = document.createElement('div');
        overlay.id = 'app_state_recovery';
        Object.assign(overlay.style, {
            position: 'fixed', inset: '0', zIndex: '100001', background: '#111e', color: '#eee',
            display: 'grid', placeItems: 'center', padding: '24px', font: '15px/1.45 sans-serif',
        });
        const panel = document.createElement('section');
        Object.assign(panel.style, {
            width: 'min(760px, 100%)', maxHeight: '90vh', overflow: 'auto', background: '#25272b',
            border: '1px solid #555', borderRadius: '12px', padding: '24px', boxShadow: '0 8px 40px #000',
        });
        panel.innerHTML = `<h1 style="margin-top:0">Application database recovery</h1>
            <p>All changes are blocked. Nothing will fall back to the old settings file.</p>
            <pre style="white-space:pre-wrap;background:#17181b;padding:12px;border-radius:7px">${this.#escape(status.error || 'Unknown database error')}</pre>
            <h2>Verified backups</h2><div data-backups>Loading backups…</div>`;
        overlay.append(panel);
        document.body.append(overlay);
        const container = panel.querySelector('[data-backups]');
        try {
            const backups = await this.#postRecovery('/api/app-state/backups/list', {});
            if (!backups.length) {
                container.textContent = 'No whole-database backup is available.';
                return;
            }
            container.textContent = '';
            for (const backup of backups) {
                const row = document.createElement('div');
                Object.assign(row.style, { display: 'grid', gridTemplateColumns: '1fr auto auto', gap: '8px', alignItems: 'center', padding: '9px 0', borderTop: '1px solid #444' });
                const label = document.createElement('span');
                label.textContent = `${backup.name} — ${(backup.size / 1048576).toFixed(1)} MB`;
                const verify = document.createElement('button');
                verify.type = 'button';
                verify.textContent = 'Verify';
                const restore = document.createElement('button');
                restore.type = 'button';
                restore.textContent = 'Restore and restart';
                verify.onclick = async () => {
                    verify.disabled = true;
                    try {
                        const result = await this.#postRecovery('/api/app-state/backups/verify', { name: backup.name });
                        verify.textContent = result.healthy ? 'Verified' : 'Failed';
                    } catch (error) {
                        console.error('Backup verification failed:', error);
                        verify.textContent = error.message;
                    } finally {
                        verify.disabled = false;
                    }
                };
                restore.onclick = async () => {
                    if (!window.confirm(`Restore ${backup.name}? The current database will be quarantined and the server will restart.`)) return;
                    restore.disabled = true;
                    restore.textContent = 'Restoring…';
                    try {
                        await this.#postRecovery('/api/app-state/backups/restore', { name: backup.name, confirm: 'RESTORE' });
                        restore.textContent = 'Restarting server…';
                    } catch (error) {
                        console.error('Backup restore failed:', error);
                        restore.textContent = error.message;
                        restore.disabled = false;
                    }
                };
                row.append(label, verify, restore);
                container.append(row);
            }
        } catch (error) {
            console.error('Backup list failed:', error);
            container.textContent = `Backup list failed: ${error.message}`;
        }
    }

    #escape(value) {
        const element = document.createElement('div');
        element.textContent = String(value);
        return element.innerHTML;
    }
}

export const appStateClient = new AppStateClient();
