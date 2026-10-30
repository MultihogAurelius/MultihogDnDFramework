import { clampRelationshipValue, relationshipBarPct } from '../extensions/multihog/src/state/relationship-math.js';

async function confirmRelationshipLogClear() {
    const { callGenericPopup, POPUP_TYPE } = await import('../popup.js');
    return Boolean(await callGenericPopup('Clear relationship history for this NPC? Relationship values will be kept.',
        POPUP_TYPE.CONFIRM, '', { okButton: 'Clear Log', cancelButton: 'Cancel' }));
}

/** Slider movement is a local preview. Canonical cards/logs change only after acknowledgement. */
export function bindNpcRelationshipControls(root, editor, { renderTier = () => '', afterSaved = () => {},
    confirmClear = confirmRelationshipLogClear,
    report = error => globalThis.toastr?.error(error.message, 'NPC relationship was not saved') } = {}) {
    const clear = root.querySelector('.rt-npc-log-clear-btn'), retry = root.ownerDocument.createElement('button');
    retry.type = 'button'; retry.textContent = 'Retry pending relationship change'; retry.hidden = true; root.append(retry);
    const fields = ['friendship', 'affection'];
    const controls = Object.fromEntries(fields.map(field => [field, {
        slider: root.querySelector(`#rt-npc-detail-${field}-slider`), input: root.querySelector(`#rt-npc-detail-${field}-input`),
        fill: root.querySelector(`#rt-npc-detail-${field}-fill`), tier: root.querySelector(`#rt-npc-detail-${field}-tier`),
    }]));
    let busy = false, retryOperation = null;
    function draw(field, value) {
        const { slider, input, fill, tier } = controls[field], positive = value >= 0;
        const color = field === 'friendship' ? (positive ? '#4ade80' : '#ef4444') : (positive ? '#f472b6' : '#a855f7');
        if (slider) slider.value = String(value);
        if (input) { input.value = String(value); input.style.color = value === 0 ? 'var(--SmartThemeEmColor, inherit)' : color; }
        if (fill) { fill.style.width = `${relationshipBarPct(value, editor.max)}%`; fill.style.left = positive ? '50%' : 'auto';
            fill.style.right = positive ? 'auto' : '50%'; fill.style.background = color; }
        if (tier) tier.innerHTML = renderTier(field, value, editor.max);
    }
    function lock() {
        for (const control of Object.values(controls)) for (const input of [control.slider, control.input]) if (input) input.disabled = busy || editor.hasPending;
        if (clear) clear.disabled = busy || editor.hasPending;
        retry.disabled = busy;
    }
    async function save(operation) {
        if (busy || !editor.isCurrent()) return;
        busy = true; lock();
        let result;
        try {
            result = await editor.save(operation);
            retryOperation = null; retry.hidden = true;
            if (!result.detached && root.isConnected !== false) {
                for (const field of fields) draw(field, editor.relationship[field]);
                if (operation.type === 'clear-log') {
                    const log = root.querySelector('.rt-npc-log-container'); if (log) log.style.display = 'none';
                }
            }
        } catch (error) {
            retryOperation = editor.hasPending ? structuredClone(operation) : null; retry.hidden = !retryOperation;
            if (editor.isCurrent()) { for (const field of fields) draw(field, editor.relationship[field]); report(error); }
        } finally { busy = false; lock(); }
        if (result && !result.detached) {
            try { await afterSaved(); }
            catch (error) { globalThis.toastr?.error(error.message, 'Relationship saved; card refresh failed'); }
        }
    }
    retry.addEventListener('click', () => { if (retryOperation) void save(retryOperation); });
    clear?.addEventListener('click', async () => {
        if (busy || editor.hasPending) return;
        busy = true; lock();
        let confirmed = false;
        try { confirmed = await confirmClear(); }
        catch (error) { if (editor.isCurrent()) report(error); }
        finally { busy = false; lock(); }
        if (confirmed && editor.isCurrent()) await save({ type: 'clear-log' });
    });
    for (const field of fields) {
        const { slider, input } = controls[field];
        if (!slider || !input) continue;
        const normalize = raw => clampRelationshipValue(Number.isFinite(Number(raw)) ? Math.trunc(Number(raw)) : editor.relationship[field], editor.max);
        slider.addEventListener('input', () => { if (!busy && !editor.hasPending) draw(field, normalize(slider.value)); });
        input.addEventListener('input', () => { if (!busy && !editor.hasPending && input.value.trim() && Number.isFinite(Number(input.value))) draw(field, normalize(input.value)); });
        const commit = source => {
            if (busy || editor.hasPending) return;
            const value = normalize(source.value); draw(field, value);
            if (value !== editor.relationship[field]) void save({ type: 'set', field, value });
        };
        slider.addEventListener('change', () => commit(slider)); input.addEventListener('change', () => commit(input));
        draw(field, editor.relationship[field]);
    }
    lock();
    return { retry: () => retryOperation ? save(retryOperation) : Promise.resolve() };
}
