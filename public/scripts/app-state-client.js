const LEASE_RENEWAL_MS = 10_000;

class AppStateClient {
    #headers = null;
    #ownerId = crypto.randomUUID();
    #leaseToken = null;
    #leaseTimer = null;
    #healthy = false;
    #writable = false;
    #nativeLoaded = false;
    #multihogLoaded = false;
    #pendingWrites = 0;
    #failed = false;
    #banner = null;
    #chatGuard = null;
    #transitionDestination = null;
    #transitionBefore = null;

    async initialize(headersProvider) {
        this.#headers = headersProvider;
        const statusResponse = await this.post('/api/app-state/status', {});
        if (!statusResponse.ok) throw new Error('Unable to inspect the application database.');
        const status = await statusResponse.json();
        if (!status.healthy) {
            this.#failed = true;
            this.#renderStatus(`Database unavailable: ${status.error || 'recovery is required'}`, 'error');
            await this.#renderRecovery(status);
            throw new Error(status.error || 'The application database is unavailable.');
        }
        this.#healthy = true;
        const leaseResponse = await this.post('/api/app-state/lease/acquire', { ownerId: this.#ownerId });
        if (!leaseResponse.ok) throw new Error('Unable to acquire the writer lease.');
        const lease = await leaseResponse.json();
        this.#writable = Boolean(lease.writable);
        this.#leaseToken = lease.token || null;
        if (this.#writable) {
            this.#leaseTimer = setInterval(() => void this.#renewLease(), LEASE_RENEWAL_MS);
            this.#renderStatus('Database connected; finishing startup…', 'pending');
        } else {
            this.#installReadOnlyGuard();
            this.#renderStatus('Read-only: another browser tab is the active writer.', 'readonly');
        }
        window.addEventListener('pagehide', () => void this.releaseLease(), { once: true });
        window.addEventListener('beforeunload', event => {
            if (this.#pendingWrites > 0 || this.#failed) {
                event.preventDefault();
                event.returnValue = '';
            }
        });
    }

    get leaseToken() { return this.#leaseToken; }
    get writable() { return this.#writable && this.#healthy && this.#nativeLoaded && this.#multihogLoaded && !this.#failed; }
    get startupReady() { return this.#healthy && this.#nativeLoaded && this.#multihogLoaded; }

    markNativeLoaded() { this.#nativeLoaded = true; this.#renderReadyState(); }
    markMultihogLoaded() { this.#multihogLoaded = true; this.#renderReadyState(); }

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

    beginWrite() {
        if (!this.writable) throw new Error('Writes are blocked until database startup and the writer lease are ready.');
        this.#pendingWrites++;
        this.#renderStatus(`Saving ${this.#pendingWrites} change${this.#pendingWrites === 1 ? '' : 's'}…`, 'pending');
    }

    finishWrite() {
        this.#pendingWrites = Math.max(0, this.#pendingWrites - 1);
        if (this.#pendingWrites === 0) this.#renderReadyState();
    }

    failWrite(error) {
        this.#pendingWrites = Math.max(0, this.#pendingWrites - 1);
        this.#failed = true;
        this.#renderStatus(`Save failed: ${error.message}`, 'error');
    }

    clearWriteFailure() { this.#failed = false; this.#renderReadyState(); }

    async post(url, body, options = {}) {
        return fetch(url, {
            method: 'POST', headers: this.#headers?.() || { 'Content-Type': 'application/json' },
            body: JSON.stringify(body), cache: 'no-cache', keepalive: Boolean(options.keepalive),
        });
    }

    async releaseLease() {
        if (!this.#leaseToken) return;
        clearInterval(this.#leaseTimer);
        const token = this.#leaseToken;
        this.#leaseToken = null;
        try { await this.post('/api/app-state/lease/release', { leaseToken: token }, { keepalive: true }); } catch { /* expiry is fallback */ }
    }

    async #renewLease() {
        try {
            const response = await this.post('/api/app-state/lease/renew', { leaseToken: this.#leaseToken });
            if (!response.ok) throw new Error('Writer lease renewal was rejected.');
        } catch (error) {
            this.#writable = false;
            this.#failed = true;
            this.#installReadOnlyGuard();
            this.#renderStatus(error.message, 'error');
        }
    }

    #renderReadyState() {
        if (this.#failed || this.#pendingWrites > 0) return;
        if (!this.#writable) return this.#renderStatus('Read-only: another browser tab is the active writer.', 'readonly');
        if (!this.startupReady) return this.#renderStatus('Database connected; finishing startup…', 'pending');
        this.#renderStatus('All changes saved', 'saved');
        setTimeout(() => { if (this.#banner?.dataset.state === 'saved') this.#banner.hidden = true; }, 2500);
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
        const colors = { error: '#9d2424', readonly: '#725b12', pending: '#315f88', saved: '#267147' };
        this.#banner.style.background = colors[state] || colors.pending;
        this.#banner.dataset.state = state;
        this.#banner.textContent = message;
        this.#banner.hidden = false;
    }

    #installReadOnlyGuard() {
        if (document.documentElement.dataset.appStateReadonly === 'true') return;
        document.documentElement.dataset.appStateReadonly = 'true';
        const block = event => {
            const target = event.target;
            if (!(target instanceof Element) || target.closest('[data-app-state-readonly-allowed="true"]')) return;
            if (target.matches('input, textarea, select, [contenteditable="true"]')) {
                event.preventDefault();
                event.stopImmediatePropagation();
            }
        };
        document.addEventListener('beforeinput', block, true);
        document.addEventListener('change', block, true);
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
            const response = await this.post('/api/app-state/backups/list', {});
            const backups = response.ok ? await response.json() : [];
            if (!backups.length) {
                container.textContent = 'No whole-database backup is available. The quarantined legacy import remains under this user’s backups folder.';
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
                    const result = await this.post('/api/app-state/backups/verify', { name: backup.name });
                    verify.textContent = result.ok && (await result.json()).healthy ? 'Verified' : 'Failed';
                };
                restore.onclick = async () => {
                    if (!window.confirm(`Restore ${backup.name}? The current database will be quarantined and the server will restart.`)) return;
                    restore.disabled = true;
                    restore.textContent = 'Restoring…';
                    const result = await this.post('/api/app-state/backups/restore', { name: backup.name, confirm: 'RESTORE' });
                    if (!result.ok) {
                        const error = await result.json().catch(() => ({}));
                        restore.textContent = error.error || 'Restore failed';
                        restore.disabled = false;
                        return;
                    }
                    restore.textContent = 'Restarting server…';
                };
                row.append(label, verify, restore);
                container.append(row);
            }
        } catch (error) {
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
