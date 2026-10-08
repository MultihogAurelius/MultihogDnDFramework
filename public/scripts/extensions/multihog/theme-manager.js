import { sendStateRequest } from './llm-client.js';
import { applyTrackerThemeToDom } from './src/ui/panel/panel-appearance.js';
import { commitGlobalValues, readStateComponent } from './src/state/sqlite-state-store.js';
import { createBarColorController } from './src/features/bar-color-controller.js';
import { resolveBarBackground } from './src/features/bar-colors.js';

let themeUndoStack = [];
let closeActiveRecolor;

export function readThemeSettings() {
    return readStateComponent('global-config', { fields: ['customTheme', 'trackerTheme', 'savedThemes',
        'connectionSource', 'connectionProfileId', 'completionPresetId', 'maxTokens', 'debugMode'] });
}

export async function selectTrackerTheme(theme, view = readThemeSettings()) {
    const result = await commitGlobalValues({ trackerTheme: theme }, { expectedRevision: view.revision });
    applyTrackerThemeToDom(result.value.trackerTheme);
    return result;
}

export async function saveThemeToLibrary(name, view, overwrite = false) {
    const label = String(name || '').trim();
    if (!label || label.length > 80) throw new Error('Use a theme name of 1–80 characters.');
    if (!view?.value.customTheme) throw new Error('Generate a custom theme before saving it.');
    if (Object.hasOwn(view.value.savedThemes || {}, label) && !overwrite) throw new Error('That saved theme already exists.');
    return commitGlobalValues({ savedThemes: { ...view.value.savedThemes, [label]: view.value.customTheme } },
        { expectedRevision: view.revision });
}

/**
 * Injects/updates the <style id="rt-custom-theme-style"> tag in <head>
 * to set the --rt-custom-* variables on :root.
 * @param {Record<string,string>|null} vars
 */
export function applyCustomTheme(vars) {
    let tag = document.getElementById('rt-custom-theme-style');
    if (!tag) {
        tag = document.createElement('style');
        tag.id = 'rt-custom-theme-style';
        document.head.appendChild(tag);
    }

    if (!vars) {
        tag.textContent = '';
        return;
    }

    let css = ':root {\n';
    for (const [key, val] of Object.entries(vars)) {
        if (val) css += `  ${key}: ${val} !important;\n`;
    }
    css += '}';
    tag.textContent = css;
}

export async function openThemeWizard(isIteration = false) {
    const view = readThemeSettings();
    const settings = view.value;

    const systemPrompt = `You are a CSS theme designer for a dark-UI RPG tracker panel.
The user will describe a visual theme in plain language. You must output ONLY a valid JSON object with these exact keys and CSS values:

{
  "--rt-custom-bg": "<CSS background value, usually rgba()>",
  "--rt-custom-blur": "<blur() value, e.g. blur(12px)>",
  "--rt-custom-border": "<full CSS border, e.g. 1px solid #rrggbb>",
  "--rt-custom-text": "<primary text color, hex or rgba>",
  "--rt-custom-text-muted": "<secondary/dimmed text color>",
  "--rt-custom-font": "<font-family stack>",
  "--rt-custom-font-mono": "<monospace font-family stack>",
  "--rt-custom-accent": "<main accent/highlight color>",
  "--rt-custom-accent-dim": "<accent color at ~40% opacity, rgba()>",
  "--rt-custom-accent-bg": "<accent color at ~10-15% opacity, rgba()>",
  "--rt-custom-card-border": "<full CSS border for inner cards>",
  "--rt-custom-shadow": "<box-shadow value>",
  "--rt-custom-header-bg": "<header background, usually semi-transparent>",
  "--rt-custom-card-bg": "<card body background, semi-transparent>",
  "--rt-custom-card-header": "<card header background, semi-transparent>"
}

Rules:
- Output ONLY the JSON object. No markdown, no code fences, no explanation.
- All colors must be valid CSS. Prefer rgba() for backgrounds (allow transparency).
- Make the theme visually coherent and beautiful. Lean into the user's description creatively.
- Ensure text colors have sufficient contrast against the background for readability.`;

    const statusEl = document.getElementById('rpg_tracker_theme_wizard_status');
    const generateBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('rpg_tracker_theme_generate'));
    const iterateBtn = /** @type {HTMLButtonElement|null} */ (document.getElementById('rpg_tracker_theme_iterate'));

    const setStatus = (msg, isError = false) => {
        if (!statusEl) return;
        statusEl.style.display = 'block';
        statusEl.style.color = isError ? '#ff7777' : 'inherit';
        statusEl.textContent = msg;
    };

    const promptText = /** @type {HTMLTextAreaElement} */ (document.getElementById('rpg_tracker_theme_prompt'))?.value?.trim();
    if (!promptText) {
        setStatus(isIteration ? '⚠ Please describe the changes you want.' : '⚠ Please describe a theme first.', true);
        return;
    }

    const iterationContext = (isIteration && settings.customTheme)
        ? `\n\nCURRENT THEME STATE (JSON):\n${JSON.stringify(settings.customTheme, null, 2)}\n\nUser wants to CHANGE this theme as follows: ${promptText}`
        : `\n\nUser description: ${promptText}`;

    if (generateBtn) generateBtn.disabled = true;
    if (iterateBtn) iterateBtn.disabled = true;
    setStatus(isIteration ? '⚡ Refining theme.' : '⚡ Generating theme.');

    let raw = '';
    try {
        raw = await sendStateRequest(settings, systemPrompt, iterationContext, null, { callerId: 'theme-wizard', scope: 'global' });
    } catch (err) {
        setStatus(`❌ Request failed: ${err.message}`, true);
        if (generateBtn) generateBtn.disabled = false;
        if (iterateBtn) iterateBtn.disabled = false;
        return;
    }

    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
        setStatus('❌ AI did not return valid JSON. Try a different prompt or model.', true);
        if (generateBtn) generateBtn.disabled = false;
        if (iterateBtn) iterateBtn.disabled = false;
        return;
    }

    let vars;
    try {
        vars = JSON.parse(jsonMatch[0]);
    } catch (e) {
        setStatus('❌ Failed to parse AI response as JSON.', true);
        if (generateBtn) generateBtn.disabled = false;
        if (iterateBtn) iterateBtn.disabled = false;
        return;
    }

    const expected = [
        '--rt-custom-bg', '--rt-custom-blur', '--rt-custom-border',
        '--rt-custom-text', '--rt-custom-text-muted', '--rt-custom-font',
        '--rt-custom-font-mono', '--rt-custom-accent', '--rt-custom-accent-dim',
        '--rt-custom-accent-bg', '--rt-custom-card-border', '--rt-custom-shadow',
        '--rt-custom-header-bg', '--rt-custom-card-bg', '--rt-custom-card-header',
    ];
    const missing = expected.filter(k => !vars[k]);
    if (missing.length > 3) {
        setStatus(`❌ AI response is missing too many theme keys: ${missing.join(', ')}`, true);
        if (generateBtn) generateBtn.disabled = false;
        if (iterateBtn) iterateBtn.disabled = false;
        return;
    }

    const after = { customTheme: vars, trackerTheme: 'rt-theme-custom' };
    try {
        await commitGlobalValues(after, { expectedRevision: view.revision });
    } catch (error) {
        setStatus(`❌ Theme was not saved: ${error.message}`, true);
        if (generateBtn) generateBtn.disabled = false;
        if (iterateBtn) iterateBtn.disabled = false;
        return;
    }
    themeUndoStack.push({ before: { customTheme: settings.customTheme, trackerTheme: settings.trackerTheme }, after });
    if (themeUndoStack.length > 20) themeUndoStack.shift();
    applyCustomTheme(vars);

    applyTrackerThemeToDom('rt-theme-custom');

    const sel = /** @type {HTMLSelectElement} */ (document.getElementById('rpg_tracker_theme_select'));
    if (sel) sel.value = 'rt-theme-custom';

    setStatus(isIteration ? '✅ Theme refined!' : '✅ Theme generated!');
    if (generateBtn) generateBtn.disabled = false;
    if (iterateBtn) iterateBtn.disabled = false;
    toastr['success'](isIteration ? 'Theme refined successfully!' : 'New theme generated and applied!', 'Theme Wizard');
    refreshSavedThemesList();
}

export function refreshSavedThemesList() {
    const container = document.getElementById('rpg_tracker_saved_themes_container');
    const list = document.getElementById('rpg_tracker_saved_themes_list');
    if (!container || !list) return;
    const view = readThemeSettings();
    const settings = view.value;

    const entries = Object.entries(settings.savedThemes || {});
    if (entries.length === 0) {
        container.style.display = 'none';
        return;
    }

    container.style.display = 'block';
    list.innerHTML = '';

    entries.forEach(([name, vars]) => {
        const row = document.createElement('div');
        row.className = 'flex-container alignitemscenter gap-1';
        row.style.background = 'rgba(255,255,255,0.05)';
        row.style.padding = '4px 8px';
        row.style.borderRadius = '4px';

        const nameSpan = document.createElement('span');
        nameSpan.textContent = name;
        nameSpan.style.flex = '1';
        nameSpan.style.fontSize = '0.85em';
        nameSpan.style.cursor = 'pointer';
        nameSpan.className = 'interactable';
        nameSpan.title = 'Click to load this theme';
        nameSpan.addEventListener('click', async () => {
            try {
                await commitGlobalValues({ customTheme: vars, trackerTheme: 'rt-theme-custom' }, { expectedRevision: view.revision });
            } catch (error) {
                toastr.error(error.message, 'Theme load failed');
                return;
            }
            applyCustomTheme(vars);

            // Update UI
            const sel = /** @type {HTMLSelectElement} */ (document.getElementById('rpg_tracker_theme_select'));
            if (sel) sel.value = 'rt-theme-custom';
            applyTrackerThemeToDom('rt-theme-custom');

            const statusEl = document.getElementById('rpg_tracker_theme_wizard_status');
            if (statusEl) {
                statusEl.style.display = 'block';
                statusEl.style.color = 'inherit';
                statusEl.textContent = `⚡ Loaded library theme: ${name}`;
            }
            refreshSavedThemesList();
        });

        const delBtn = document.createElement('i');
        delBtn.className = 'fa-solid fa-trash-can interactable';
        delBtn.style.fontSize = '0.8em';
        delBtn.style.opacity = '0.5';
        delBtn.title = 'Delete theme';
        delBtn.addEventListener('click', async () => {
            if (confirm(`Are you sure you want to delete the theme "${name}"?`)) {
                const savedThemes = { ...settings.savedThemes };
                delete savedThemes[name];
                try {
                    await commitGlobalValues({ savedThemes }, { expectedRevision: view.revision });
                } catch (error) {
                    toastr.error(error.message, 'Theme deletion failed');
                    return;
                }
                refreshSavedThemesList();
                toastr['info'](`Deleted theme: ${name}`, 'Theme Library');
            }
        });

        row.appendChild(nameSpan);
        row.appendChild(delBtn);
        list.appendChild(row);
    });
}

export function handleRecolor(barId, currentBg, targetEl, { onRefresh } = {}) {
    if (!barId) return;
    if (typeof onRefresh !== 'function') throw new TypeError('The color editor requires a render callback.');

    if (closeActiveRecolor && !closeActiveRecolor()) return;

    const controller = createBarColorController(barId);
    const supportsChangeAnimation = !!targetEl?.matches?.('.rt-hp-bar-wrap, .rt-progress-bar-wrap, .rt-weight-bar-wrap, .rt-battery-wrap, .rt-barrel-color-control');

    let cfg = controller.initial;
    if (!cfg) {
        const isHP = barId.endsWith(':HP') || barId.includes(':HPBAR') || barId.endsWith(':HP');
        const color = resolvePickerColor(currentBg, targetEl);
        const hasExplicitMarkerColor = targetEl?.dataset?.recolorExplicitColor === 'true';

        if (isHP && !hasExplicitMarkerColor) {
            cfg = { mode: 'dynamic', color: '#00ffaa', color2: '#ff5555' };
        } else {
            cfg = { mode: 'solid', color: color };
        }
    } else if (typeof cfg === 'string') {
        cfg = { mode: 'solid', color: cfg };
    }

    let applyLive = () => {};
    let saving = false;

    const popup = document.createElement('div');
    popup.id = 'rt-recolor-popup';
    popup.style.cssText = `
            position: fixed; z-index: 999999; background: #252535; border: 1px solid rgba(255,255,255,0.3);
            border-radius: 12px; padding: 14px; box-shadow: 0 12px 40px rgba(0,0,0,0.75);
            backdrop-filter: blur(16px); color: #ffffff !important; font-family: sans-serif; width: 240px;
        `;

    const close = () => {
        if (saving) return false;
        controller.cancel();
        popup.remove();
        document.removeEventListener('mousedown', onOutside);
        if (closeActiveRecolor === close) closeActiveRecolor = null;
        try { onRefresh(); }
        catch (error) { toastr.error(error.message, 'Bar display refresh failed'); }
        return true;
    };
    const persist = async value => {
        if (saving) return;
        saving = true;
        popup.querySelectorAll('button, input').forEach(control => { control.disabled = true; });
        try {
            await controller.apply(value);
            saving = false;
            close();
        } catch (error) {
            saving = false;
            popup.querySelectorAll('button, input').forEach(control => { control.disabled = false; });
            toastr.error(`${error.message} Reload if the configuration changed.`, 'Bar color save failed');
        }
    };

    const renderContent = () => {
        popup.innerHTML = `
                <div style="display:flex; flex-direction:column; gap:12px;">
                    <div style="font-size:0.85em; font-weight:bold; opacity:0.8; letter-spacing:0.05em; text-transform:uppercase;">Bar Settings</div>
                    <div style="font-size:0.7em;opacity:.7;">Preview colors here. OK saves; Cancel or clicking outside discards changes.</div>
                    
                    <div style="display:flex; background:rgba(0,0,0,0.3); border-radius:6px; padding:2px;">
                        <button class="mode-btn" data-mode="solid" style="flex:1; border:none; background:${cfg.mode === 'solid' ? 'rgba(255,255,255,0.15)' : 'transparent'}; color:white; font-size:0.75em; padding:4px; border-radius:4px; cursor:pointer;">Solid</button>
                        <button class="mode-btn" data-mode="gradient" style="flex:1; border:none; background:${cfg.mode === 'gradient' ? 'rgba(255,255,255,0.15)' : 'transparent'}; color:white; font-size:0.75em; padding:4px; border-radius:4px; cursor:pointer;">Gradient</button>
                        <button class="mode-btn" data-mode="dynamic" style="flex:1; border:none; background:${cfg.mode === 'dynamic' ? 'rgba(255,255,255,0.15)' : 'transparent'}; color:white; font-size:0.75em; padding:4px; border-radius:4px; cursor:pointer;">Dynamic</button>
                    </div>

                    <div id="recolor-controls" style="display:flex; align-items:center; gap:10px; min-height:40px;">
                        ${cfg.mode === 'dynamic' ? `
                            <span style="font-size:0.8em; opacity:0.7;">HP-based coloring active</span>
                        ` : `
                            <input id="color1" type="color" value="${cfg.color}" style="width:40px; height:30px; border:1px solid rgba(255,255,255,0.2); border-radius:4px; cursor:pointer; background:rgba(255,255,255,0.1);" />
                            ${cfg.mode === 'gradient' ? `
                                <span style="font-size:1.2em; opacity:0.5;">&rarr;</span>
                                <input id="color2" type="color" value="${cfg.color2 || cfg.color}" style="width:40px; height:30px; border:1px solid rgba(255,255,255,0.2); border-radius:4px; cursor:pointer; background:rgba(255,255,255,0.1);" />
                            ` : ''}
                        `}
                    </div>

                    <label style="display:flex; align-items:center; gap:8px; font-size:0.8em; opacity:0.85; cursor:pointer; user-select:none; margin-top:-4px; margin-bottom:4px;">
                        <input id="show-as-percentage" type="checkbox" ${cfg.showAsPercentage ? 'checked' : ''} style="margin:0; cursor:pointer;" />
                        <span>Show as Percentage</span>
                    </label>

                    ${supportsChangeAnimation ? `<label style="display:flex; align-items:center; gap:8px; font-size:0.8em; opacity:0.85; cursor:pointer; user-select:none; margin-top:-6px; margin-bottom:4px;">
                        <input id="animate-bar-changes" type="checkbox" ${cfg.animateChanges ? 'checked' : ''} style="margin:0; cursor:pointer;" />
                        <span>Animate Changes</span>
                    </label>` : ''}

                    <div style="display:flex; gap:6px; margin-top:4px;">
                        <button id="recolor-ok" style="flex:1.5; padding:6px; border-radius:6px; border:none; background:var(--rt-accent-bg, #00ffaa); color:#000; font-weight:bold; cursor:pointer; font-size:0.85em;">OK</button>
                        <button id="recolor-cancel" style="flex:1; padding:6px; border-radius:6px; border:1px solid rgba(255,255,255,0.2); background:rgba(255,255,255,0.05); color:white; cursor:pointer; font-size:0.85em;">Cancel</button>
                        <button id="recolor-reset" style="flex:1; padding:6px; border-radius:6px; border:1px solid rgba(255,255,255,0.2); background:rgba(255,255,255,0.05); color:white; cursor:pointer; font-size:0.85em;" title="Reset to defaults">Reset</button>
                    </div>
                </div>
            `;

        popup.querySelectorAll('.mode-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                cfg.mode = /** @type {HTMLElement} */ (btn).dataset.mode;
                if (cfg.mode === 'gradient' && !cfg.color2) cfg.color2 = cfg.color;
                renderContent();
                applyLive();
            });
        });

        const c1 = popup.querySelector('#color1');
        const c2 = popup.querySelector('#color2');
        const pctCheckbox = popup.querySelector('#show-as-percentage');
        const animationCheckbox = popup.querySelector('#animate-bar-changes');

        if (pctCheckbox) {
            pctCheckbox.addEventListener('change', (e) => {
                cfg.showAsPercentage = /** @type {HTMLInputElement} */ (e.target).checked;
                applyLive();
            });
        }

        if (animationCheckbox) {
            animationCheckbox.addEventListener('change', (e) => {
                cfg.animateChanges = /** @type {HTMLInputElement} */ (e.target).checked;
                applyLive();
            });
        }

        // --- Live preview while dragging: only patch bar color in-place, no re-render ---
        const patchBarColor = () => {
            document.querySelectorAll(`[data-recolor-id="${CSS.escape(barId)}"]`).forEach(wrap => {
                const max = Number(wrap.dataset.rtBarMax);
                const current = Number(wrap.dataset.rtBarCurrent);
                const pct = max > 0 && Number.isFinite(current) ? current / max * 100 : null;
                const bg = resolveBarBackground(cfg, currentBg, pct, barId);
                if (wrap.classList.contains('rt-hp-bar-wrap')) { wrap.querySelector('.rt-hp-bar').style.background = bg; }
                else if (wrap.classList.contains('rt-xp-bar-wrap')) { wrap.querySelector('.rt-xp-bar').style.background = bg; }
                else if (wrap.classList.contains('rt-progress-bar-wrap')) { wrap.querySelector('.rt-progress-bar').style.background = bg; }
                else if (wrap.classList.contains('rt-weight-bar-wrap')) { wrap.querySelector('.rt-weight-bar').style.background = bg; }
                else if (wrap.classList.contains('rt-gauge-wrap')) { wrap.querySelector('.rt-gauge-bg').style.background = bg; }
                else if (wrap.classList.contains('rt-clock-icon')) {
                    const m = wrap.style.background.match(/(\d+(?:\.\d+)?)%/);
                    const pct = m ? m[1] : '0';
                    wrap.style.background = `conic-gradient(${bg} ${pct}%, transparent 0)`;
                }
                else if (wrap.classList.contains('rt-battery-wrap')) { 
                    wrap.style.borderColor = bg;
                    wrap.querySelector('.rt-battery-fill').style.background = bg; 
                    wrap.querySelector('.rt-battery-nub').style.background = bg;
                }
                else if (wrap.classList.contains('rt-orbs-container')) { wrap.querySelectorAll('.rt-orb.filled').forEach(el => { el.style.background = bg; el.style.boxShadow = `0 0 5px ${bg}`; }); }
                else if (wrap.classList.contains('rt-slots-container')) { wrap.querySelectorAll('.rt-slot-fill').forEach(el => { el.style.background = bg; }); }
                else if (wrap.classList.contains('rt-phase-container')) { 
                    wrap.querySelectorAll('.rt-phase-node.past, .rt-phase-node.current').forEach(el => { el.style.background = bg; el.style.borderColor = bg; });
                    wrap.querySelectorAll('.rt-phase-node.current').forEach(el => { el.style.boxShadow = `0 0 8px ${bg}`; });
                    wrap.querySelectorAll('.rt-phase-line.filled').forEach(el => { el.style.background = bg; });
                }
                else if (wrap.classList.contains('rt-barrel-color-control')) {
                    const direction = wrap.dataset.barrelDirection;
                    const fill = wrap.parentElement?.querySelector(`.rt-barrel-fill[data-barrel-direction="${direction}"]`);
                    if (fill) fill.style.background = bg;
                    const value = wrap.closest('.rt-barrel-row')?.querySelector(`.rt-barrel-value[data-barrel-direction="${direction}"]`);
                    if (value) {
                        if (/^linear-gradient\(/i.test(bg)) {
                            value.style.background = bg;
                            value.style.webkitBackgroundClip = 'text';
                            value.style.backgroundClip = 'text';
                            value.style.color = 'transparent';
                        } else {
                            value.style.background = '';
                            value.style.webkitBackgroundClip = '';
                            value.style.backgroundClip = '';
                            value.style.color = bg;
                        }
                    }
                }
                else if (wrap.classList.contains('rt-stars-icon')) { wrap.style.color = bg; }
            });
        };
        applyLive = patchBarColor;

        if (c1) {
            c1.addEventListener('input', (e) => {
                cfg.color = /** @type {HTMLInputElement} */ (e.target).value;
                patchBarColor();
            });
            c1.addEventListener('change', () => { applyLive(); });
        }
        if (c2) {
            c2.addEventListener('input', (e) => {
                cfg.color2 = /** @type {HTMLInputElement} */ (e.target).value;
                patchBarColor();
            });
            c2.addEventListener('change', () => { applyLive(); });
        }

        popup.querySelector('#recolor-ok').addEventListener('click', () => { void persist(cfg); });

        popup.querySelector('#recolor-cancel').addEventListener('click', close);

        popup.querySelector('#recolor-reset').addEventListener('click', () => { void persist(undefined); });
    };

    renderContent();
    document.body.appendChild(popup);

    const rect = targetEl.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - 120;
    let top = rect.top - popup.offsetHeight - 12;
    left = Math.max(8, Math.min(left, window.innerWidth - 248));
    if (top < 8) top = rect.bottom + 12;
    popup.style.left = left + 'px';
    popup.style.top = top + 'px';

    const onOutside = (e) => {
        if (!popup.contains(e.target)) {
            close();
        }
    };

    closeActiveRecolor = close;
    document.addEventListener('mousedown', onOutside);
}

/** Converts a CSS marker color into the hexadecimal value native color inputs require. */
function resolvePickerColor(background, targetEl) {
    const source = String(background || '').trim();
    const colorToken = source.match(/#[0-9a-fA-F]{3,8}/)?.[0]
        || source.match(/rgba?\([^)]*\)/i)?.[0]
        || source.match(/\b[a-zA-Z]+\b/g)?.find(token => !['linear', 'gradient', 'radial', 'conic', 'deg', 'to'].includes(token.toLowerCase()))
        || '#ff0000';

    const doc = targetEl?.ownerDocument || document;
    const probe = doc.createElement('span');
    probe.style.color = colorToken;
    if (!probe.style.color) return '#ff0000';
    const mount = doc.body || doc.documentElement;
    mount.appendChild(probe);
    const resolved = doc.defaultView?.getComputedStyle(probe).color || probe.style.color;
    probe.remove();
    const rgb = resolved.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!rgb) return '#ff0000';
    return `#${rgb.slice(1, 4).map(value => Number(value).toString(16).padStart(2, '0')).join('')}`;
}

export async function undoThemeChange() {
    if (themeUndoStack.length === 0) {
        toastr['info']('No steps to undo.', 'Theme Wizard');
        return;
    }
    const view = readThemeSettings();
    const record = themeUndoStack.at(-1);
    if (Object.entries(record.after).some(([key, value]) => JSON.stringify(view.value[key]) !== JSON.stringify(value))) {
        throw new Error('The theme changed after this step. Undo will not overwrite a different theme.');
    }
    await commitGlobalValues(record.before, { expectedRevision: view.revision });
    themeUndoStack.pop();
    applyCustomTheme(record.before.customTheme);
    applyTrackerThemeToDom(record.before.trackerTheme);
    const select = document.getElementById('rpg_tracker_theme_select');
    if (select) select.value = record.before.trackerTheme;
    const wizard = document.getElementById('rpg_tracker_theme_wizard_block');
    if (wizard) wizard.style.display = record.before.trackerTheme === 'rt-theme-custom' ? 'block' : 'none';
    const statusEl = document.getElementById('rpg_tracker_theme_wizard_status');
    if (statusEl) {
        statusEl.style.display = 'block';
        statusEl.style.color = 'inherit';
        statusEl.textContent = `Undone last change. (${themeUndoStack.length} steps remaining)`;
    }
}
