import { Popup, POPUP_RESULT } from '../popup.js';
import { DEFAULT_MAP_THEME, FACTORY_MAP_THEME_PRESETS, MAP_THEME_FIELDS, normalizeMapTheme, applyMapThemeToRoot } from '../extensions/multihog/src/state/map-themes.js';
import { createMapThemeQueue } from './map-theme-queue.js';
import { readMapThemePreferences } from './map-theme-editor.js';
import { onManagedMainChanged } from './main-prompt-slot.js';

const bindings = new WeakMap();
export function bindMapThemeControls({ document = globalThis.document, read = readMapThemePreferences,
    readFile, scale = async source => source, context = () => ({ Popup, POPUP_RESULT }),
    report = error => globalThis.toastr?.error(error.message, 'Map theme was not saved') } = {}) {
    const previous = bindings.get(document); if (previous) { previous.refresh(); return previous; }
    const field = suffix => document.getElementById('rpg_map_theme_' + suffix);
    const listeners = [], listen = (node, event, handler) => { if (node) { node.addEventListener(event, handler); listeners.push(() => node.removeEventListener(event, handler)); } };
    let busy = false;
    const queue = createMapThemeQueue({ preview: paint, saved: paint, report });
    const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function renderMapThemeColorControls() {
    const container = document.getElementById('rpg_map_theme_colors');
    if (!container || container.childElementCount) return;
    let currentGroup = '';
    for (const field of MAP_THEME_FIELDS) {
        if (field.group !== currentGroup) {
            currentGroup = field.group;
            const heading = document.createElement('div');
            heading.className = 'rt-map-theme-group-title';
            heading.textContent = currentGroup;
            container.appendChild(heading);
        }
        const label = document.createElement('label');
        label.className = 'rt-map-theme-color';
        label.title = `Choose the ${field.label.toLowerCase()} color`;

        const picker = document.createElement('input');
        picker.type = 'color';
        picker.dataset.mapThemeKey = field.key;
        picker.setAttribute('aria-label', `${field.label} color picker`);

        const name = document.createElement('span');
        name.textContent = field.label;

        const hex = document.createElement('input');
        hex.type = 'text';
        hex.className = 'text_pole';
        hex.maxLength = 7;
        hex.spellcheck = false;
        hex.dataset.mapThemeKey = field.key;
        hex.dataset.mapThemeHex = 'true';
        hex.setAttribute('aria-label', `${field.label} hex color`);

        label.append(picker, name, hex);
        container.appendChild(label);
    }
}

function syncMapThemePresetSelect(settings) {
    const select = document.getElementById('rpg_map_theme_preset');
    if (!select) return;
    const previous = String(settings.activeMapThemePresetId || '');
    select.replaceChildren();

    const custom = document.createElement('option');
    custom.value = '';
    custom.textContent = 'Custom (unsaved)';
    select.appendChild(custom);

    const factoryGroup = document.createElement('optgroup');
    factoryGroup.label = 'Factory themes';
    for (const preset of FACTORY_MAP_THEME_PRESETS) {
        const option = document.createElement('option');
        option.value = preset.id;
        option.textContent = preset.name;
        factoryGroup.appendChild(option);
    }
    select.appendChild(factoryGroup);

    const savedEntries = Object.entries(settings.savedMapThemePresets || {});
    if (savedEntries.length) {
        const savedGroup = document.createElement('optgroup');
        savedGroup.label = 'Your presets';
        for (const [name] of savedEntries.sort(([a], [b]) => a.localeCompare(b))) {
            const option = document.createElement('option');
            option.value = `user:${name}`;
            option.textContent = name;
            savedGroup.appendChild(option);
        }
        select.appendChild(savedGroup);
    }
    select.value = [...select.options].some(option => option.value === previous) ? previous : '';
    const deleteButton = document.getElementById('rpg_map_theme_delete');
    if (deleteButton) deleteButton.disabled = !select.value.startsWith('user:');
}

function syncMapThemeImageUi(settings) {
    const theme = normalizeMapTheme(settings.mapTheme);
    const preview = document.getElementById('rpg_map_theme_bg_preview');
    const urlInput = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_map_theme_bg_url'));
    const overlayInput = /** @type {HTMLInputElement|null} */ (document.getElementById('rpg_map_theme_bg_overlay'));
    const overlayValue = document.getElementById('rpg_map_theme_bg_overlay_val');
    const strength = theme.backgroundImageStrength;
    if (preview) {
        const alpha = Math.round(strength * 2.55).toString(16).padStart(2, '0');
        preview.style.backgroundColor = theme.background;
        preview.style.backgroundImage = theme.backgroundImage
            ? `linear-gradient(${theme.background}${alpha}, ${theme.background}${alpha}), url(${JSON.stringify(theme.backgroundImage)})`
            : 'none';
    }
    if (urlInput) urlInput.value = /^https?:\/\//i.test(theme.backgroundImage) ? theme.backgroundImage : '';
    if (overlayInput) overlayInput.value = String(strength);
    if (overlayValue) overlayValue.textContent = `${strength}%`;
}


    function paint(settings) {
        renderMapThemeColorControls();
        applyMapThemeToRoot(settings.mapTheme, document.documentElement);
        for (const { key } of MAP_THEME_FIELDS) for (const node of document.querySelectorAll('#rpg_map_theme_colors [data-map-theme-key="' + key + '"]')) node.value = settings.mapTheme[key];
        syncMapThemeImageUi(settings); syncMapThemePresetSelect(settings);
    }
    function refresh() { paint(queue.hasWork() && queue.view() || read()); }
    async function save(build, message) {
        if (busy) return;
        busy = true;
        const controls = [...document.querySelectorAll('#rpg_map_theme_colors input'), ...['preset', 'load', 'save', 'delete', 'reset', 'bg_upload', 'bg_file', 'bg_url', 'bg_clear', 'bg_overlay'].map(field).filter(Boolean)].map(node => [node, node.disabled]);
        controls.forEach(([node]) => { node.disabled = true; });
        let acknowledged = false;
        try {
            const editor = await queue.review(), operation = await build(editor.read());
            if (!operation || !editor.isCurrent()) return;
            const result = await editor.commit(operation); if (result.detached || !editor.isCurrent()) return;
            acknowledged = true; paint(editor.read());
            if (message) globalThis.toastr?.success(typeof message === 'function' ? message(result) : message, 'Map Themes');
        } catch (error) { report(Object.assign(error, { acknowledged })); }
        finally {
            busy = false; controls.forEach(([node, disabled]) => { node.disabled = disabled; });
            try { refresh(); } catch (error) { report(error); }
        }
    }
    renderMapThemeColorControls();
    for (const node of document.querySelectorAll('#rpg_map_theme_colors input[data-map-theme-key]')) {
        const change = event => {
            if (busy || node.disabled) return;
            const key = node.dataset.mapThemeKey, raw = node.value.trim();
            if (!/^#[0-9a-f]{6}$/i.test(raw)) { if (event.type === 'change') node.value = (queue.view() || read()).mapTheme[key]; return; }
            try { void queue.stage({ [key]: raw.toLowerCase() }, event.type === 'change').catch(report); } catch (error) { report(error); }
        };
        listen(node, 'input', change); listen(node, 'change', change);
    }
    listen(field('preset'), 'change', () => { if (field('delete')) field('delete').disabled = !String(field('preset').value).startsWith('user:'); });
    listen(field('load'), 'click', () => { const presetId = field('preset')?.value || ''; void save(() => ({ type: 'load', presetId }), 'Map theme loaded.'); });
    listen(field('reset'), 'click', () => { void save(() => ({ type: 'load', presetId: 'factory:ember' }), 'Map theme reset to Ember.'); });
    listen(field('save'), 'click', () => { void save(async preferences => {
        const { Popup, POPUP_RESULT } = context();
        const name = String(await Popup.show.input('Save Map Theme', 'Name this map theme preset:', 'My Map Theme') || '').trim();
        if (!name) return null;
        const existing = Object.keys(preferences.savedMapThemePresets).find(key => key.toLowerCase() === name.toLowerCase());
        if (existing && await Popup.show.confirm('Replace Map Theme?', 'Replace the saved map theme “' + escape(existing) + '”?') !== (POPUP_RESULT?.AFFIRMATIVE ?? 1)) return null;
        return { type: 'save', name, overwrite: !!existing };
    }, result => 'Saved ' + result.name + '.'); });
    listen(field('delete'), 'click', () => {
        const id = field('preset')?.value || ''; if (!id.startsWith('user:')) return;
        const name = id.slice(5);
        void save(async () => {
            const { Popup, POPUP_RESULT } = context();
            if (await Popup.show.confirm('Delete Map Theme?', 'Delete the saved map theme “' + escape(name) + '”?') !== (POPUP_RESULT?.AFFIRMATIVE ?? 1)) return null;
            return { type: 'delete', name };
        }, result => 'Deleted ' + result.name + '.');
    });
    listen(field('bg_upload'), 'click', () => field('bg_file')?.click());
    listen(field('bg_file'), 'change', () => {
        const input = field('bg_file'), file = input.files?.[0]; input.value = ''; if (!file) return;
        void save(async () => ({ type: 'patch', values: { backgroundImage: await scale(await readFile(file)) } }), 'Map background image set.');
    });
    listen(field('bg_url'), 'change', () => { const backgroundImage = field('bg_url').value.trim(); void save(() => ({ type: 'patch', values: { backgroundImage } })); });
    listen(field('bg_clear'), 'click', () => { void save(() => ({ type: 'patch', values: { backgroundImage: '' } })); });
    const overlay = field('bg_overlay');
    for (const event of ['input', 'change']) listen(overlay, event, () => {
        if (busy || overlay.disabled) return;
        try { void queue.stage({ backgroundImageStrength: Number(overlay.value) }, event === 'change').catch(report); } catch (error) { report(error); }
    });
    const unsubscribe = onManagedMainChanged(refresh);
    const binding = { refresh, flush: queue.flush, dispose() { unsubscribe(); listeners.forEach(remove => remove()); bindings.delete(document); } };
    bindings.set(document, binding); refresh(); return binding;
}
export function refreshMapThemeControls(document = globalThis.document) { bindings.get(document)?.refresh(); }
