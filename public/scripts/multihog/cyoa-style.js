import { readCyoaVisualConfiguration } from './cyoa-configuration-editor.js';
import { CYOA_DEFAULTS } from './cyoa-configuration-contract.js';

function parseCyoaHexColor(hex, fallback = '#ffffff') {
    const s = String(hex || '').trim();
    return /^#[0-9a-f]{6}$/i.test(s) ? s : fallback;
}

function cyoaHexToRgba(hex, alpha) {
    const h = parseCyoaHexColor(hex, '#ffffff');
    const r = parseInt(h.slice(1, 3), 16);
    const g = parseInt(h.slice(3, 5), 16);
    const b = parseInt(h.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${alpha})`;
}

/** @param {Record<string, any>|undefined|null} cfg */
export function readCyoaStyleSettings(cfg) {
    cfg = { ...CYOA_DEFAULTS, ...cfg };
    const buttonHex = parseCyoaHexColor(cfg.buttonColor, CYOA_DEFAULTS.buttonColor);
    const buttonOpacity = cfg.buttonOpacity ?? CYOA_DEFAULTS.buttonOpacity;
    const br = parseInt(buttonHex.slice(1, 3), 16);
    const bg = parseInt(buttonHex.slice(3, 5), 16);
    const bb = parseInt(buttonHex.slice(5, 7), 16);
    const mechHex = parseCyoaHexColor(cfg.mechColor, CYOA_DEFAULTS.mechColor);
    const mechAccentHex = parseCyoaHexColor(cfg?.mechAccentColor, '');
    const choiceAccentHex = parseCyoaHexColor(cfg?.choiceAccentColor, '');
    const textColor = (cfg?.buttonTextColor && /^#[0-9a-f]{6}$/i.test(cfg.buttonTextColor))
        ? cfg.buttonTextColor
        : 'var(--SmartThemeBodyColor, #e8e8e8)';
    const borderColor = (cfg?.buttonBorderColor && /^#[0-9a-f]{6}$/i.test(cfg.buttonBorderColor))
        ? cyoaHexToRgba(cfg.buttonBorderColor, 0.55)
        : 'transparent';
    const borderHover = (cfg?.buttonBorderColor && /^#[0-9a-f]{6}$/i.test(cfg.buttonBorderColor))
        ? cyoaHexToRgba(cfg.buttonBorderColor, 0.75)
        : 'transparent';
    const choiceStripe = choiceAccentHex ? `2px solid ${cyoaHexToRgba(choiceAccentHex, 0.45)}` : 'none';
    return {
        bg: `rgba(${br},${bg},${bb},${buttonOpacity})`,
        bgHv: `rgba(${Math.min(br + 40, 255)},${Math.min(bg + 20, 255)},${Math.min(bb + 60, 255)},${Math.min(buttonOpacity + 0.05, 1)})`,
        bgAc: `rgba(${Math.min(br + 60, 255)},${Math.min(bg + 30, 255)},${Math.min(bb + 80, 255)},${Math.min(buttonOpacity + 0.1, 1)})`,
        textColor,
        borderColor,
        borderHover,
        choiceStripe,
        choicePadding: choiceAccentHex ? '8px' : '0',
        mechColor: mechHex,
        mechBg: cyoaHexToRgba(parseCyoaHexColor(cfg.mechBgColor, mechHex), cfg.mechBgOpacity ?? CYOA_DEFAULTS.mechBgOpacity),
        dcColor: parseCyoaHexColor(cfg.dcColor, CYOA_DEFAULTS.dcColor),
        modColor: parseCyoaHexColor(cfg.modColor, CYOA_DEFAULTS.modColor),
        tagColor: parseCyoaHexColor(cfg.tagColor, CYOA_DEFAULTS.tagColor),
        rollStripe: mechAccentHex ? `3px solid ${cyoaHexToRgba(mechAccentHex, 0.45)}` : '',
    };
}

export function updateCyoaStyle() {
    const st = readCyoaStyleSettings(readCyoaVisualConfiguration());
    const css = `
        .mes_text .rt-cyoa-choices,
        .mes_text choices {
            display: flex !important;
            flex-direction: column !important;
            gap: 5px !important;
            margin: 14px 0 4px !important;
            padding: 0 0 0 ${st.choicePadding} !important;
            border-left: ${st.choiceStripe} !important;
        }
        .mes_text .rt-cyoa-choices > p,
        .mes_text .rt-cyoa-choices > div,
        .mes_text choices > p,
        .mes_text choices > div {
            margin: 0 !important;
            padding: 0 !important;
            line-height: 0 !important;
            font-size: 0 !important;
        }
        .mes_text .rt-cyoa-choices > br,
        .mes_text choices > br,
        .mes_text .rt-cyoa-choices > p > br,
        .mes_text choices > p > br {
            display: none !important;
        }
        .mes_text p:has(> button:only-child) {
            margin: 0 !important;
            padding: 0 !important;
            line-height: 0 !important;
        }
        .mes_text p:has(> button:nth-of-type(2)) {
            display: flex !important;
            flex-direction: column !important;
            gap: 5px !important;
            margin: 14px 0 4px !important;
            padding: 0 0 0 ${st.choicePadding} !important;
            border-left: ${st.choiceStripe} !important;
            line-height: 0 !important;
            font-size: 0 !important;
        }
        .mes_text p:has(> button:nth-of-type(2)) > br {
            display: none !important;
        }
        .mes_text p:has(> button:nth-of-type(2)) > button {
            margin: 0 !important;
            font-size: 0.9rem !important;
            line-height: 1.4 !important;
        }
        .mes_text p:empty {
            display: none !important;
        }
        /* rem (not em): wrappers use font-size:0 to kill gaps; em collapses text to nothing mid-stream */
        .mes_text button:not([class]),
        .mes_text button[data-cyoa-bound] {
            display: block !important;
            width: 100% !important;
            text-align: left !important;
            -webkit-appearance: none !important;
            appearance: none !important;
            background-color: ${st.bg} !important;
            background-image: none !important;
            border: 1px solid ${st.borderColor} !important;
            border-radius: 5px !important;
            color: ${st.textColor} !important;
            font-size: 0.9rem !important;
            padding: 6px 10px !important;
            margin: 0 !important;
            cursor: pointer !important;
            transition: background-color 0.15s, border-color 0.15s, transform 0.1s !important;
            line-height: 1.4 !important;
            font-family: inherit !important;
            box-shadow: none !important;
            outline: none !important;
            box-sizing: border-box !important;
        }
        .mes_text button:not([class]):empty,
        .mes_text button[data-cyoa-bound]:empty,
        .mes_text button.rt-cyoa-incomplete {
            display: none !important;
        }
        .mes_text button:not([class]):hover,
        .mes_text button[data-cyoa-bound]:hover {
            background-color: ${st.bgHv} !important;
            border-color: ${st.borderHover} !important;
            transform: translateX(2px) !important;
        }
        .mes_text button:not([class]):active,
        .mes_text button[data-cyoa-bound]:active {
            background-color: ${st.bgAc} !important;
            transform: translateX(1px) !important;
        }
        .mes_text button[data-cyoa-bound] .rt-cyoa-mech {
            color: ${st.mechColor} !important;
            background: ${st.mechBg} !important;
            border-radius: 3px !important;
            padding: 0 4px !important;
            font-family: var(--rt-font-mono, ui-monospace, monospace) !important;
            font-size: 0.92em !important;
            white-space: normal !important;
            overflow-wrap: anywhere !important;
            word-break: break-word !important;
            box-decoration-break: clone !important;
            -webkit-box-decoration-break: clone !important;
        }
        .mes_text button[data-cyoa-bound] .rt-cyoa-dc {
            color: ${st.dcColor} !important;
            font-weight: 600 !important;
        }
        .mes_text button[data-cyoa-bound] .rt-cyoa-mod {
            color: ${st.modColor} !important;
        }
        .mes_text button[data-cyoa-bound] .rt-cyoa-tag {
            color: ${st.tagColor} !important;
            font-weight: 600 !important;
        }
        ${st.rollStripe ? `.mes_text button[data-cyoa-bound]:has(.rt-cyoa-mech) {
            border-left: ${st.rollStripe} !important;
        }` : ''}
    `;
    let style = document.getElementById('cyoa-dynamic-style');
    if (!style) {
        style = document.createElement('style');
        style.id = 'cyoa-dynamic-style';
        document.head.appendChild(style);
    }
    style.textContent = css;
}
