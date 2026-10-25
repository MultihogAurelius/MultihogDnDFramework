import { createMapDirectEditor } from './map-direct-editor.js';
import { captureUpdaterTask } from './updater-actions.js';
const bindings = new WeakMap();

/** A form's editor/task targets are captured before any asynchronous work. */
export function bindMapDirectControls(root, { siteId = null, siteRoot = null, onSuccess, busy = () => false,
    notify = () => {}, summarize = () => ({ kind: 'success', message: 'Map Updater finished.' }),
    createEditor = createMapDirectEditor, captureTask = captureUpdaterTask } = {}) {
    const scope = root?.querySelector?.('.rt-immersion-map') || root;
    if (!scope) return;
    const toggle = scope.querySelector('.rt-map-updater-direct-toggle'), panel = scope.querySelector('.rt-map-updater-direct-panel');
    const input = scope.querySelector('.rt-map-updater-direct-input'), lookback = scope.querySelector('.rt-map-updater-direct-lookback');
    const buttons = [...scope.querySelectorAll('.rt-map-updater-direct-run')], status = scope.querySelector('.rt-map-updater-direct-status');
    if (!toggle && !input && !lookback && !buttons.length) return;
    const nodes = [toggle, panel, input, lookback, status, ...buttons], previous = bindings.get(scope);
    if (previous?.handle.editor.isCurrent() && previous.siteId === siteId && previous.siteRoot === siteRoot
        && nodes.length === previous.nodes.length && nodes.every((node, index) => node === previous.nodes[index])) return previous.handle;
    previous?.dispose();
    const listeners = new AbortController();
    const listen = (node, type, handler) => node?.addEventListener(type, handler, { signal: listeners.signal });
    const setStatus = text => { if (status) status.textContent = text; };
    const editor = createEditor({ onError: error => setStatus(error.message), onSaved: () => setStatus('') });
    const paintOpen = open => { if (panel) panel.hidden = !open; if (toggle) {
        toggle.classList.toggle('active', open); toggle.setAttribute('aria-expanded', String(open));
    } };
    paintOpen(siteRoot ? true : Boolean(editor.value.mapUpdaterDirectPromptOpen));
    if (input) input.value = siteRoot ? '' : editor.value.mapUpdaterDirectPrompt || '';
    if (lookback) lookback.value = String(editor.value.mapUpdaterDirectLookback ?? editor.value.routerLookback ?? 10);
    const report = error => { if (editor.isCurrent()) { setStatus(error.message); notify('error', error.message); } };
    const stage = values => { try { editor.stage(values); setStatus('Saving…'); } catch (error) { report(error); } };
    const controls = [toggle, input, lookback, ...buttons].filter(Boolean);
    let running = false;
    const run = async () => {
        if (!editor.isCurrent() || running) return;
        if (busy()) return notify('warning', 'Another agent is already running.');
        if (siteRoot && !siteId) return notify('error', 'Reopen the inspector before running Map Updater.');
        const task = captureTask(), instruction = String(input?.value || '').trim();
        running = true;
        const count = Math.max(0, Math.min(100, parseInt(String(lookback?.value ?? editor.value.mapUpdaterDirectLookback ?? editor.value.routerLookback ?? 10), 10) || 0));
        if (lookback) lookback.value = String(count);
        for (const control of controls) control.disabled = true;
        try {
            editor.stage({ mapUpdaterDirectLookback: count, ...(!siteRoot && input ? { mapUpdaterDirectPrompt: String(input.value || '') } : {}) }, 0);
            await editor.flush();
            if (!editor.isCurrent() || !task.isCurrent()) return;
            setStatus('Running Map Updater…');
            const result = await task.run({ lookback: count, instruction, siteId });
            if (!editor.isCurrent() || !task.isCurrent() || result.detached) return;
            if (result.ok) {
                if (input && !siteRoot) await editor.save({ mapUpdaterDirectPrompt: '' });
                if (!editor.isCurrent()) return;
                if (input) input.value = '';
                await onSuccess?.();
                if (!editor.isCurrent()) return;
            }
            const summary = summarize(result); setStatus(summary.message); notify(summary.kind, summary.message);
        } catch (error) { report(error); }
        finally { running = false; if (editor.isCurrent()) for (const control of controls) control.disabled = false; }
    };
    listen(toggle, 'click', async event => {
        event.preventDefault(); event.stopPropagation(); if (!editor.isCurrent()) return;
        const open = Boolean(panel?.hidden); toggle.disabled = true;
        try { if (!siteRoot) await editor.save({ mapUpdaterDirectPromptOpen: open });
            if (editor.isCurrent()) { paintOpen(open); if (open) input?.focus(); }
        } catch (error) { report(error); } finally { if (editor.isCurrent()) toggle.disabled = false; }
    });
    listen(input, 'input', () => { if (!siteRoot) stage({ mapUpdaterDirectPrompt: String(input.value || '') }); });
    listen(input, 'keydown', event => { if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault(); void run();
    } });
    listen(lookback, 'change', () => { const count = Math.max(0, Math.min(100, parseInt(String(lookback.value), 10) || 0));
        lookback.value = String(count); stage({ mapUpdaterDirectLookback: count });
    });
    for (const button of buttons) listen(button, 'click', event => { event.preventDefault(); event.stopPropagation(); void run(); });
    const handle = { editor, run };
    bindings.set(scope, { handle, siteId, siteRoot, nodes, dispose: () => listeners.abort() });
    return handle;
}
