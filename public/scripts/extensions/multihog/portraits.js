import { getRequestHeaders } from '../../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../../popup.js';
import { readVisualState, readVisualChatId as getActiveChatId } from '../../multihog/visual-state.js';
import { normalizeLocationPath } from '../../multihog/location-path.js';
import { findMemoActorId, memoActorSelector } from '../../multihog/memo-actor-identity.js';
import { captureVisualScan, readScopedVisualCatalog } from '../../multihog/visual-catalog.js';
import { refreshDatabaseCampaign } from './src/state/sqlite-state-store.js';
import { getChatIdentity, getChatViewSignal } from '../../chat-state-client.js';
import { runImageGeneration } from '../../multihog/image-generation-client.js';
import { resolveImageSubjectContext } from '../../multihog/visual-subject-client.js';
import { createVisualReferenceEditor } from '../../multihog/visual-reference-editor.js';
import { createVisualPreferencesEditor } from '../../multihog/visual-preferences.js';
import { generateVisualPrompt } from '../../multihog/portrait-generation-client.js';
import { resolveCampaignPlayer } from './src/state/player-identity.js';
import { parseMemoBlocks } from './renderer.js';
import { escapeHtml } from './memo-processor.js';
import {
    purgeAllPortraitData,
    resolvePortraitDisplaySrc,
    normalizeEntityName,
    lookupCustomPortraitSrc,
} from './portrait-storage.js';
import { SECRET_KEYS, secret_state, writeSecret } from '../../secrets.js';

/**
 * Portrait/location AI generation toast — info/success can be hidden via settings.
 * @param {'info'|'success'|'warning'|'error'} level
 * @param {string} message
 * @param {string} [title]
 * @param {object} [options] toastr options (e.g. timeOut)
 */
export function imageGenToast(level, message, title = 'RPG Tracker', options) {
    const lvl = String(level || 'info').toLowerCase();
    if (readVisualState().hideImageGenToasts && (lvl === 'info' || lvl === 'success')) return;
    const fn = toastr[lvl] || toastr['info'];
    if (options) fn(message, title, options);
    else fn(message, title);
}

// Re-export portrait key helpers (single source of truth in portrait-storage.js)
export { normalizeEntityName, lookupCustomPortraitSrc } from './portrait-storage.js';

export function capturePortraitReferenceEditor(entityName, selector = null) {
    return createVisualReferenceEditor({ field: 'customPortraits', key: normalizeEntityName(entityName), selector });
}

export async function applyPortraitData(entityName, src, selector = null) {
    return capturePortraitReferenceEditor(entityName, selector).apply(src);
}

// ── Pollinations.ai model list (image-only, sorted cheapest → most expensive) ──
export const POLLINATIONS_IMAGE_MODELS = [
    // Budget
    { id: 'flux',                  label: 'Flux',                       tier: 'Budget' },
    { id: 'zimage',                label: 'ZImage',                     tier: 'Budget' },
    { id: 'qwen-image',            label: 'Qwen Image',                 tier: 'Budget' },
    { id: 'kontext',               label: 'Kontext',                    tier: 'Budget' },
    { id: 'wan-image',             label: 'Wan Image',                  tier: 'Budget' },
    // Standard
    { id: 'wan-image-pro',         label: 'Wan Image Pro',              tier: 'Standard' },
    { id: 'seedream',              label: 'Seedream',                   tier: 'Standard' },
    { id: 'seedream5',             label: 'Seedream 5',                 tier: 'Standard' },
    { id: 'seedream-pro',          label: 'Seedream Pro',               tier: 'Standard' },
    { id: 'klein',                 label: 'Klein',                      tier: 'Standard' },
    { id: 'p-image',               label: 'P-Image',                    tier: 'Standard' },
    { id: 'nova-canvas',           label: 'Nova Canvas',                tier: 'Standard' },
    { id: 'grok-imagine',          label: 'Grok Imagine',               tier: 'Standard' },
    // Premium
    { id: 'nanobanana',            label: 'NanoBanana',                 tier: 'Premium' },
    { id: 'nanobanana-2',          label: 'NanoBanana 2',               tier: 'Premium' },
    { id: 'nanobanana-pro',        label: 'NanoBanana Pro',             tier: 'Premium' },
    { id: 'ideogram-v4-turbo',     label: 'Ideogram v4 Turbo',          tier: 'Premium' },
    { id: 'ideogram-v4-balanced',  label: 'Ideogram v4 Balanced',       tier: 'Premium' },
    { id: 'ideogram-v4-quality',   label: 'Ideogram v4 Quality',        tier: 'Premium' },
    { id: 'gptimage',              label: 'GPT Image',                  tier: 'Premium' },
    { id: 'gptimage-large',        label: 'GPT Image Large',            tier: 'Premium' },
    { id: 'gpt-image-2',           label: 'GPT Image 2',                tier: 'Premium' },
    { id: 'grok-imagine-pro',      label: 'Grok Imagine Pro',           tier: 'Premium' },
];


/**
 * Requests a validated character image prompt from committed server-owned sources.
 * @param {string} entityName
 * @returns {Promise<string>} The generated image prompt text
 */
export async function generatePortraitPrompt(entityName, context) {
    return generateVisualPrompt('character', entityName, context);
}

/**
 * Generates a portrait prompt specifically for an NPC lorebook entry.
 * The server reads the scoped NPC body by immutable subject identity.
 * @param {string} entityName - The NPC's display name
 * @returns {Promise<string>} The generated image prompt text
 */
export async function generateNpcPortraitPrompt(entityName, context) {
    return generateVisualPrompt('npc', entityName, context);
}


/**
 * Shows the generated prompt in an editable popup with Copy + Generate options.
 * @param {string} prompt
 * @param {string} entityName
 * @param {function} localApply - callback to apply a portrait URL
 * @param {function} refresh - callback to refresh the view
 */
export async function showPortraitPromptPopup(prompt, entityName, localApply, refresh, context = captureImageContext()) {
    const s = readVisualState();
    const preferences = createVisualPreferencesEditor(['portraitSkipPromptDialog']);

    const isNative = (context?.source || s.portraitGeneratorSource) === 'native';
    const subText = isNative
        ? 'Edit the prompt below, then copy it or generate with the configured image provider'
        : 'Edit the prompt below, then copy it or generate with the server image service';

    const textareaId = `rt-ai-prompt-${Date.now()}`;
    const skipCheckboxId = `rt-skip-prompt-${Date.now()}`;
    const popupContent = `<div style="padding:10px;min-width:320px;max-width:500px;">
        <b style="display:block;margin-bottom:8px;">🤖 AI Portrait Prompt — ${escapeHtml(entityName)}</b>
        <div style="font-size:0.8em;opacity:0.6;margin-bottom:8px;">${escapeHtml(subText)}</div>
        <textarea id="${textareaId}" style="width:100%;min-height:120px;resize:vertical;font-size:0.9em;padding:8px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:rgba(0,0,0,0.3);color:inherit;box-sizing:border-box;">${escapeHtml(prompt)}</textarea>
        <label style="display:flex;align-items:center;gap:6px;font-size:0.8em;margin-top:8px;cursor:pointer;user-select:none;opacity:0.8;">
            <input id="${skipCheckboxId}" type="checkbox" style="margin:0;cursor:pointer;"/>
            Don't show this dialog again (Auto-Generate & Auto-Apply)
        </label>
    </div>`;

    const popupOpts = {
        okButton: isNative ? '🎨 Generate with Native Extension' : '🎨 Generate with Pollinations',
        cancelButton: 'Cancel',
        wide: false,
        customButtons: [
            { text: '📋 Copy Prompt', result: 3, classes: ['menu_button'] },
        ],
    };

    let finalPrompt = prompt;
    let skipChecked = false;
    setTimeout(() => {
        const ta = /** @type {HTMLTextAreaElement|null} */ (document.getElementById(textareaId));
        if (ta) {
            ta.addEventListener('input', () => { finalPrompt = ta.value; });
            ta.focus();
            ta.setSelectionRange(ta.value.length, ta.value.length);
        }
        const chk = /** @type {HTMLInputElement|null} */ (document.getElementById(skipCheckboxId));
        if (chk) {
            chk.addEventListener('change', () => { skipChecked = chk.checked; });
        }
    }, 0);

    const result = await callGenericPopup(popupContent, POPUP_TYPE.CONFIRM, '', popupOpts);

    if (result === 3) {
        // Copy to clipboard
        try {
            await navigator.clipboard.writeText(finalPrompt);
            toastr['success']('Portrait prompt copied to clipboard.', 'RPG Tracker');
        } catch {
            toastr['warning']('Could not copy to clipboard.', 'RPG Tracker');
        }
    } else if (result) {
        if (skipChecked) {
            await preferences.commit({ portraitSkipPromptDialog: true });
        }
        await generateWithPollinations(finalPrompt, entityName, localApply, refresh, context);
    }
}

/**
 * Direct image generation backend helper. Generates the image based on settings source.
 * @param {string} prompt
 * @param {string} entityName
 * @param {{ signal?: AbortSignal, allowFallback?: boolean, context?: object }} [opts]
 * @returns {Promise<string>} managed image reference
 */
export async function generatePortraitDirect(prompt, entityName, opts = {}) {
    const context = opts.context || captureImageContext();
    const viewSignal = getChatViewSignal();
    const source = context.source === 'native' ? 'native' : 'pollinations';
    const externalSignal = opts.signal;
    const allowFallback = opts.allowFallback !== false;

    if (source === 'pollinations' && !await ensurePollinationsKey()) throw new Error('Pollinations API key is required');
    const identity = getChatIdentity();
    if (context.chatId && (viewSignal.aborted || identity.state !== 'loaded' || identity.chatId !== context.chatId)) {
        throw Object.assign(new Error('The campaign changed before the image was queued.'), { code: 'CAMPAIGN_CHANGED' });
    }
    const job = await runImageGeneration({ ...context, source, imageType: context.imageType || 'portrait',
        ...(context.target ? { expectedChatRevision: identity.revision } : {}),
        ...(opts.preview ? { target: null, expectedVisualRevision: null } : {}), prompt, allowFallback, signal: externalSignal,
        headers: getRequestHeaders() });
    if (context.target && !opts.preview) await refreshDatabaseCampaign(context.chatId);
    return job.output.reference;
}

/** Capture the original campaign before any prompt/image await or UI navigation. */
export function captureImageContext() {
    if (arguments.length) throw new TypeError('Campaign image targets require an inspected immutable subject.');
    const identity = getChatIdentity();
    const chatId = identity.state === 'loaded' ? identity.chatId : null;
    return Object.freeze({ chatId, expectedChatRevision: chatId ? identity.revision : null,
        expectedVisualRevision: null,
        target: null,
        model: readVisualState().pollinationsModel || 'flux', source: readVisualState().portraitGeneratorSource || 'pollinations' });
}

/**
 * Ensures the user has a Pollinations API key set. If not, shows an entry popup.
 * @returns {Promise<boolean>} Whether the server secret authority has a key
 */
export async function ensurePollinationsKey() {
    if (secret_state[SECRET_KEYS.POLLINATIONS]) return true;


    const inputId = `rt-pollinations-key-${Date.now()}`;
    const popupContent = `<div style="padding:10px;min-width:300px;">
        <b style="display:block;margin-bottom:8px;">🔑 Pollinations API Key Required</b>
        <div style="font-size:0.85em;opacity:0.75;margin-bottom:10px;line-height:1.5;">
            <b>Why Pollinations?</b> Pollinations.ai offers image generation models (like Flux and ZImage) via API keys linked to a GitHub account. It operates on a pay-as-you-go / quest system.
            <br><br>
            All you need is a <b>GitHub account</b> to generate a permanent API key.
            <br><br>
            Get your key at:<br>
            <a href="https://enter.pollinations.ai/#keys" target="_blank" style="color:#7ec8e3;font-weight:bold;">🔗 enter.pollinations.ai/#keys</a>
        </div>
        <input id="${inputId}" type="password" class="text_pole" placeholder="Paste your API key here (sk_… or pk_…)" style="width:100%;box-sizing:border-box;"/>
    </div>`;

    let keyValue = '';
    setTimeout(() => {
        const inp = /** @type {HTMLInputElement|null} */ (document.getElementById(inputId));
        if (inp) {
            inp.addEventListener('input', () => { keyValue = inp.value.trim(); });
            inp.focus();
        }
    }, 0);

    const result = await callGenericPopup(popupContent, POPUP_TYPE.CONFIRM, '', {
        okButton: 'Save & Continue',
        cancelButton: 'Cancel',
        wide: false,
    });

    if (result && keyValue) {
        const saved = await savePollinationsKey(keyValue);
        if (saved) $('#rpg_tracker_pollinations_key').val('').attr('placeholder', 'Stored securely');
        return saved;
    }
    return false;
}

/** Store the image credential in SillyTavern's server-side secret authority. */
export async function savePollinationsKey(value) {
    const key = String(value || '').trim();
    if (!key) return Boolean(secret_state[SECRET_KEYS.POLLINATIONS]);
    return Boolean(await writeSecret(SECRET_KEYS.POLLINATIONS, key, 'Multihog Pollinations'));
}

export function hasPollinationsKey() {
    return Boolean(secret_state[SECRET_KEYS.POLLINATIONS]);
}

/**
 * Generates an image via Pollinations.ai and shows the preview/approve popup.
 * @param {string} prompt
 * @param {string} entityName
 * @param {function} localApply
 * @param {function} refresh
 */
export async function generateWithPollinations(prompt, entityName, localApply, refresh, context = captureImageContext()) {
    const isNative = context.source === 'native';
    const preferences = isNative ? null : createVisualPreferencesEditor(['pollinationsModel']);
    let currentModel = isNative ? '' : (preferences.value.pollinationsModel || 'flux');
    let modelSave = Promise.resolve();

    const showPreview = async (preGeneratedUrl = null) => {
        const modelOptions = isNative ? '' : POLLINATIONS_IMAGE_MODELS.map(m => {
            const sel = m.id === currentModel ? 'selected' : '';
            return `<option value="${m.id}" ${sel}>${m.label} (${m.tier})</option>`;
        }).join('');

        const selectId = `rt-poll-model-${Date.now()}`;
        const imgId = `rt-poll-img-${Date.now()}`;
        const spinnerId = `rt-poll-spinner-${Date.now()}`;
        const errorId = `rt-poll-error-${Date.now()}`;

        // Fire generation immediately or use pre-generated/cropped URL
        const genPromise = preGeneratedUrl ? Promise.resolve(preGeneratedUrl)
            : generatePortraitDirect(prompt, entityName, { context: isNative ? { ...context, source: 'native' } : { ...context, model: currentModel }, preview: true });
        genPromise.then(dataUrl => {
            const img = document.getElementById(imgId);
            const spinner = document.getElementById(spinnerId);
            if (img) { img.src = dataUrl; img.style.display = 'block'; }
            if (spinner) spinner.style.display = 'none';
        }).catch(err => {
            const spinner = document.getElementById(spinnerId);
            const errEl = document.getElementById(errorId);
            if (spinner) spinner.style.display = 'none';
            if (errEl) { errEl.textContent = `⚠ ${err.message}`; errEl.style.display = 'block'; }
        });

        const modelPickerHtml = isNative ? '' : `<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
                <label style="font-size:0.82em;opacity:0.8;white-space:nowrap;">Model:</label>
                <select id="${selectId}" class="text_pole" style="flex:1;font-size:0.85em;">${modelOptions}</select>
            </div>`;
        const spinnerLabel = isNative ? 'Generating image with native extension…' : 'Generating image…';

        const popupContent = `<div style="padding:10px;min-width:320px;max-width:460px;">
            <b style="display:block;margin-bottom:8px;">🖼️ Generated Portrait — ${escapeHtml(entityName)}</b>
            <div style="position:relative;text-align:center;margin-bottom:10px;min-height:200px;">
                <div id="${spinnerId}" style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-size:0.9em;opacity:0.6;">
                    <i class="fa-solid fa-spinner fa-spin" style="margin-right:6px;"></i>${spinnerLabel}
                </div>
                <img id="${imgId}" style="max-width:100%;max-height:400px;border-radius:8px;display:none;margin:0 auto;" />
                <div id="${errorId}" style="display:none;color:#ff6b6b;font-size:0.9em;margin-top:10px;"></div>
            </div>
            ${modelPickerHtml}
            <div style="font-size:0.72em;opacity:0.45;margin-top:2px;">Prompt: ${escapeHtml(prompt.substring(0, 100))}${prompt.length > 100 ? '…' : ''}</div>
        </div>`;

        const popupOpts = {
            okButton: '✅ Apply Portrait', cancelButton: 'Cancel', wide: false,
            customButtons: [
                { text: '🔄 Regenerate', result: 3, classes: ['menu_button'] },
                { text: '✂️ Crop', result: 4, classes: ['menu_button'] }
            ],
        };

        if (!isNative) {
            setTimeout(() => {
                const sel = /** @type {HTMLSelectElement|null} */ (document.getElementById(selectId));
                if (sel) sel.addEventListener('change', () => {
                    const selected = sel.value;
                    sel.disabled = true;
                    modelSave = preferences.commit({ pollinationsModel: selected }).then(() => {
                        currentModel = selected;
                    });
                    modelSave.catch(err => {
                        sel.value = currentModel;
                        toastr['error'](`Cannot save image model: ${err.message}`, 'RPG Tracker');
                    }).finally(() => { sel.disabled = false; });
                });
            }, 0);
        }

        const result = await callGenericPopup(popupContent, POPUP_TYPE.CONFIRM, '', popupOpts);
        // Closing a preview never makes an unacknowledged selection a generation policy.
        if (result) await modelSave;

        if (result === 3) {
            await showPreview(); // Regenerate
        } else if (result === 4) {
            // Crop button clicked
            try {
                const dataUrl = await genPromise;
                const cropped = await callGenericPopup(
                    'Set the crop position of the portrait',
                    POPUP_TYPE.CROP,
                    '',
                    { cropImage: dataUrl, cropAspect: 1 }
                );
                if (cropped) {
                    await showPreview(cropped);
                } else {
                    await showPreview(dataUrl);
                }
            } catch (err) {
                toastr['error']('Cannot crop — generation failed: ' + err.message, 'RPG Tracker');
                await showPreview();
            }
        } else if (result) {
            // Wait for generation to finish, then apply the native-resolution image.
            try {
                const dataUrl = await genPromise;
                if (context.chatId && getActiveChatId() !== context.chatId) throw new Error('Reopen the original campaign before applying this image.');
                await localApply(dataUrl);
                if (typeof refresh === 'function') refresh();
                imageGenToast('success', `Portrait applied for ${entityName}!`, 'RPG Tracker');
            } catch (err) {
                toastr['error']('Cannot apply — generation failed: ' + err.message, 'RPG Tracker');
            }
        }
    };

    await showPreview();
}


/**
 * Scans the current [CHARACTER] block in state memo for character names.
 * Uses the same HP-line and plain-name parsing as party/enemy scanners.
 * @param {object} [settings]
 * @returns {string[]}
 */
export function getCharacterBlockNames(settings) {
    const s = settings || readVisualState();
    if (!s.currentMemo) return [];
    const blocks = parseMemoBlocks(s.currentMemo);
    const charBlock = blocks['CHARACTER'] || '';
    const names = [];
    for (const line of charBlock.split('\n')) {
        const cleanLine = line.trim().replace(/^\s*[-*+•–—](?:\s+|(?=[A-Za-z]))/, '');
        if (!cleanLine) continue;
        const hpMatch = cleanLine.match(/^(.+?):\s*([\d,]+)(?:\/([\d,]+))?\s*HP/i);
        if (hpMatch) {
            names.push(hpMatch[1].trim());
            continue;
        }
        if (names.length === 0) {
            const plainNameColonMatch = cleanLine.match(/^(.+?):\s*(.*)/);
            if (plainNameColonMatch) {
                if (plainNameColonMatch[1].trim().toLowerCase() === 'name') {
                    names.push(plainNameColonMatch[2].trim());
                } else {
                    names.push(plainNameColonMatch[1].trim());
                }
            } else {
                names.push(cleanLine);
            }
        }
    }
    return names.filter(Boolean);
}

/** @param {object} [settings] @returns {string|null} */
export function getPrimaryCharacterBlockName(settings) {
    const names = getCharacterBlockNames(settings);
    return names[0] || null;
}

/**
 * Resolve only the campaign's immutable player subject, never a label alias.
 * @param {object} [settings]
 * @param {string} [pcName]
 * @returns {string} display-ready src or ''
 */
export function resolvePortraitSrcForPlayerCharacter(settings, pcName) {
    const s = settings || readVisualState();
    return lookupCustomPortraitSrc(s, pcName, undefined, null, null, 'player');
}

/**
 * Scans the current PARTY block in state memo for member names.
 * @returns {string[]} list of party member names
 */
export function getPartyMembers() {
    const s = readVisualState();
    if (!s.currentMemo) return [];
    const blocks = parseMemoBlocks(s.currentMemo);
    const partyBlock = blocks['PARTY'];
    if (!partyBlock) return [];

    const lines = partyBlock.split('\n').map(l => l.trim()).filter(Boolean);
    const partyMembers = [];
    for (const line of lines) {
        // Strip leading bullet markers before parsing
        const cleanLine = line.replace(/^\s*[-*+•–—](?:\s+|(?=[A-Za-z]))/, '');
        // Match "Name: X/Y HP"
        const hpMatch = cleanLine.match(/^(.+?):\s*([\d,]+)(?:\/([\d,]+))?\s*HP/i);
        if (hpMatch) {
            partyMembers.push(hpMatch[1].trim());
        }
    }
    return partyMembers;
}

function getPlayerNameForPortrait(settings) {
    return resolveCampaignPlayer(settings).name || getPrimaryCharacterBlockName(settings);
}

/**
 * Queue a portrait for the campaign player when auto-generation is enabled.
 * @param {object} settings
 * @param {function} refresh
 * @param {{ seedKnownOnly?: boolean, newOnly?: boolean }} [opts]
 */
function triggerPlayerPortraitAutoGenIfNeeded(settings, refresh, { seedKnownOnly = false, newOnly = false } = {}) {
    const name = getPlayerNameForPortrait(settings);
    if (!name || (newOnly && knownEntities.has('player'))) return;
    knownEntities.add('player');
    if (!seedKnownOnly && settings.portraitAutoGeneratePlayer && settings.enablePortraits !== false) {
        triggerBackgroundPortraitGeneration(name, refresh, { kind: 'player' });
    }
}

/**
 * Sequentially auto-generates and auto-applies portraits for all party members and the player character.
 * Skips those who already have portraits.
 * @param {function} refresh - callback to refresh the UI
 */
export async function autoGeneratePartyPortraits(refresh) {
    const s = readVisualState();
    if (!s.currentMemo) {
        toastr['warning']('No live state memo found.', 'RPG Tracker');
        return;
    }

    const blocks = parseMemoBlocks(s.currentMemo);
    const targets = new Map();
    
    // Include player character (from CHARACTER block)
    const charBlock = blocks['CHARACTER'] || '';
    for (const line of charBlock.split('\n')) {
        const cleanLine = line.trim().replace(/^\s*[-*+•–—](?:\s+|(?=[A-Za-z]))/, '');
        const hpMatch = cleanLine.match(/^(.+?):\s*([\d,]+)(?:\/([\d,]+))?\s*HP/i);
        if (hpMatch) targets.set('player', { name: hpMatch[1].trim(), selector: { kind: 'player' } });
    }

    // Include party members
    const partyBlock = blocks['PARTY'] || '';
    for (const line of partyBlock.split('\n')) {
        const cleanLine = line.trim().replace(/^\s*[-*+•–—](?:\s+|(?=[A-Za-z]))/, '');
        const hpMatch = cleanLine.match(/^(.+?):\s*([\d,]+)(?:\/([\d,]+))?\s*HP/i);
        if (hpMatch) {
            const name = hpMatch[1].trim();
            const actorId = findMemoActorId(s.memoActorBindings, name);
            const selector = actorId ? { kind: 'actor', actorId } : { kind: 'character', label: name };
            targets.set(actorId || `character:${name.toLowerCase()}`, { name, selector });
        }
    }

    const partyMembers = Array.from(targets.values());
    if (partyMembers.length === 0) {
        toastr['warning']('No party members or characters found in the current state memo.', 'RPG Tracker');
        return;
    }

    // Filter out those who already have a portrait
    const toGenerate = partyMembers.filter(({ name, selector }) => !hasPortrait(name, selector, s));
    if (toGenerate.length === 0) {
        imageGenToast('info', 'All party members and characters already have portraits.', 'RPG Tracker');
        return;
    }

    imageGenToast('info', `Starting auto-generation for ${toGenerate.length} party members...`, 'RPG Tracker');
    let successCount = 0;

    const sourceChatId = getActiveChatId();
    const assertCurrent = captureVisualScan();
    for (const { name, selector } of toGenerate) {
        assertCurrent?.();
        if (getActiveChatId() !== sourceChatId) break;
        imageGenToast('info', `Generating for ${name}...`, 'RPG Tracker');
        try {
            const context = await resolveImageSubjectContext(selector);
            const prompt = await generatePortraitPrompt(name, context);
            await generatePortraitDirect(prompt, name, { context });
            successCount++;
            if (typeof refresh === 'function') refresh();
        } catch (err) {
            toastr['error'](`Failed for ${name}: ${err.message}`, 'RPG Tracker');
        }
    }

    if (successCount > 0) {
        imageGenToast('success', `Finished! Applied ${successCount} party portraits.`, 'RPG Tracker');
    }
}

/**
 * Sequentially auto-generates and auto-applies portraits for all enemies (COMBAT block).
 * Skips enemies who already have portraits.
 * @param {function} refresh - callback to refresh the UI
 */
export async function autoGenerateEnemyPortraits(refresh) {
    const s = readVisualState();
    const enemies = getEnemyEntities();
    if (enemies.length === 0) {
        toastr['warning']('No enemies found in the current COMBAT block.', 'RPG Tracker');
        return;
    }

    // Filter out those who already have a portrait
    const toGenerate = enemies.map(name => {
        const actorId = findMemoActorId(s.memoActorBindings, name);
        return { name, selector: actorId ? { kind: 'actor', actorId } : { kind: 'character', label: name } };
    }).filter(({ name, selector }) => !hasPortrait(name, selector, s));
    if (toGenerate.length === 0) {
        imageGenToast('info', 'All enemies already have portraits.', 'RPG Tracker');
        return;
    }

    imageGenToast('info', `Starting auto-generation for ${toGenerate.length} enemies...`, 'RPG Tracker');
    let successCount = 0;

    const sourceChatId = getActiveChatId();
    const assertCurrent = captureVisualScan();
    for (const { name, selector } of toGenerate) {
        assertCurrent?.();
        if (getActiveChatId() !== sourceChatId) break;
        imageGenToast('info', `Generating for enemy ${name}...`, 'RPG Tracker');
        try {
            const context = await resolveImageSubjectContext(selector);
            const prompt = await generatePortraitPrompt(name, context);
            await generatePortraitDirect(prompt, name, { context });
            successCount++;
            if (typeof refresh === 'function') refresh();
        } catch (err) {
            toastr['error'](`Failed for enemy ${name}: ${err.message}`, 'RPG Tracker');
        }
    }

    if (successCount > 0) {
        imageGenToast('success', `Finished! Applied ${successCount} enemy portraits.`, 'RPG Tracker');
    }
}

/**
 * Removes all custom portraits from the settings.
 * @param {function} refresh - callback to refresh the UI
 */
export async function removeAllPortraits(refresh) {
    await purgeAllPortraitData();
    toastr['success']('Portrait references cleared for this campaign.', 'RPG Tracker');
    if (typeof refresh === 'function') refresh();
}

// Keep track of names currently generating to avoid duplicate requests
const activeGenerations = new Set();


/**
 * Checks if a custom portrait already exists for the given entity name.
 * @param {string} name
 * @returns {boolean}
 */
export function hasPortrait(name, selector = null, settings = readVisualState()) {
    if (selector?.kind === 'player') {
        return !!lookupCustomPortraitSrc(settings, name, undefined, null, null, 'player');
    }
    return !!lookupCustomPortraitSrc(settings, name, undefined, selector?.entryId ?? null, selector?.actorId ?? null);
}

/**
 * Scans the current COMBAT block in state memo for combatants who are not party members or characters.
 * @returns {string[]} list of enemy names
 */
export function getEnemyEntities() {
    const s = readVisualState();
    if (!s.currentMemo) return [];
    const blocks = parseMemoBlocks(s.currentMemo);
    
    // Gather all party/character names to exclude
    const excludeNames = new Set();
    const partyMembers = getPartyMembers();
    for (const name of partyMembers) {
        excludeNames.add(name.toUpperCase());
    }
    
    const charBlock = blocks['CHARACTER'] || '';
    for (const line of charBlock.split('\n')) {
        const cleanLine = line.trim().replace(/^\s*[-*+•–—](?:\s+|(?=[A-Za-z]))/, '');
        const hpMatch = cleanLine.match(/^(.+?):\s*([\d,]+)(?:\/([\d,]+))?\s*HP/i);
        if (hpMatch) excludeNames.add(hpMatch[1].trim().toUpperCase());
    }

    const combatBlock = blocks['COMBAT'] || '';
    const lines = combatBlock.split('\n').map(l => l.trim()).filter(Boolean);
    const enemies = [];
    for (const line of lines) {
        if (/Combat Round\s*\d+/i.test(line)) continue;
        const cleanLine = line.replace(/^\s*[-*+•–—](?:\s+|(?=[A-Za-z]))/, '');
        const hpMatch = cleanLine.match(/^(.+?):\s*([\d,]+)(?:\/([\d,]+))?\s*HP/i);
        if (hpMatch) {
            const name = hpMatch[1].trim();
            if (!excludeNames.has(name.toUpperCase())) {
                enemies.push(name);
            }
        }
    }
    return enemies;
}

const REVISION_CONFLICT_RETRIES = 2;
const backgroundVisualQueues = new Map();

function canRetryBackgroundVisual(error, attempt) {
    // A queued image may already have incurred provider work and be available for review.
    return attempt < REVISION_CONFLICT_RETRIES && !error?.jobId
        && ['REVISION_CONFLICT', 'CHAT_CHANGED', 'IMAGE_SUBJECT_CONFLICT'].includes(error?.code);
}

// Every applied image advances the campaign's shared visual revision. Wait for
// the commit and campaign refresh before the next job inspects its subject.
function enqueueBackgroundVisualGeneration(chatId, generate) {
    const previous = backgroundVisualQueues.get(chatId) ?? Promise.resolve();
    const queued = previous.then(generate, generate).finally(() => {
        if (backgroundVisualQueues.get(chatId) === queued) backgroundVisualQueues.delete(chatId);
    });
    backgroundVisualQueues.set(chatId, queued);
}

async function waitForRevisionConflictRetry(err, sourceChatId, assertScanCurrent) {
    assertScanCurrent?.();
    if (getChatIdentity().chatId !== sourceChatId) throw err;
    await new Promise(resolve => setTimeout(resolve, 150));
    assertScanCurrent?.();
    if (getChatIdentity().chatId !== sourceChatId) throw err;
}

/** Schedule a portrait for the captured campaign without blocking the caller. */
export function triggerBackgroundPortraitGeneration(name, refresh, selector = null) {
    const s = readVisualState();
    try { selector ||= memoActorSelector(s.memoActorBindings, name); }
    catch (error) { console.warn('[Multihog] Portrait target unavailable:', error.message); return; }
    const alreadyHas = hasPortrait(name, selector, s);
    const sourceChatId = getChatIdentity().chatId;
    const generationKey = `${sourceChatId}:${selector.kind}:${selector.entryId || selector.actorId || 'player'}`;
    const alreadyGenerating = activeGenerations.has(generationKey);
    console.log(`[RPG Tracker] triggerBackgroundPortraitGeneration for "${name}". alreadyHasPortrait:`, alreadyHas, `alreadyGenerating:`, alreadyGenerating);
    if (!sourceChatId || alreadyHas) return;
    if (alreadyGenerating) return;

    const assertScanCurrent = captureVisualScan();
    activeGenerations.add(generationKey);
    imageGenToast('info', `Auto-generating portrait for ${name}...`, 'RPG Tracker');
    enqueueBackgroundVisualGeneration(sourceChatId, async () => {
        try {
            let applied = false;
            for (let attempt = 0; ; attempt++) {
                assertScanCurrent?.();
                if (getChatIdentity().chatId !== sourceChatId || hasPortrait(name, selector)) return;
                try {
                    const context = await resolveImageSubjectContext(selector);
                    const prompt = selector?.kind === 'npc'
                        ? await generateNpcPortraitPrompt(name, context)
                        : await generatePortraitPrompt(name, context);
                    console.log(`[RPG Tracker] Generated prompt for "${name}":`, prompt);
                    if (!prompt) {
                        console.warn(`[RPG Tracker] Could not generate prompt for ${name} - no context found.`);
                        break;
                    }
                    console.log(`[RPG Tracker] Calling generatePortraitDirect for "${name}"...`);
                    await generatePortraitDirect(prompt, name, { context });
                    applied = true;
                    break;
                } catch (err) {
                    if (!canRetryBackgroundVisual(err, attempt)) throw err;
                    await waitForRevisionConflictRetry(err, sourceChatId, assertScanCurrent);
                }
            }
            if (!applied) return;
            imageGenToast('success', `Portrait auto-generated and applied for ${name}!`, 'RPG Tracker');
            if (typeof refresh === 'function') {
                console.log(`[RPG Tracker] Triggering UI refresh callback...`);
                refresh();
            }
        } catch (err) {
            if (err?.code === 'CAMPAIGN_CHANGED') return;
            console.error(`[RPG Tracker] Background portrait generation failed for ${name}:`, err);
            const errMsg = String(err.message || err);
            const is524 = errMsg.includes('524') || errMsg.includes('timeout') || errMsg.includes('Upstream');
            if (is524) {
                toastr['warning'](
                    `Portrait generation for "${name}" failed: LLM connection timed out (524). The portrait prompt is written by your main LLM model — check your State Tracker connection settings and ensure it is online.`,
                    'RPG Tracker',
                    { timeOut: 8000 }
                );
            } else {
                toastr['error'](`Portrait generation failed for "${name}": ${errMsg.substring(0, 120)}`, 'RPG Tracker');
            }
        } finally {
            activeGenerations.delete(generationKey);
            console.log(`[RPG Tracker] Removed "${name}" from activeGenerations. Remaining:`, Array.from(activeGenerations));
        }
    });
}

// Track entities already in the party/combat to avoid auto-generating on page refresh (F5)
const knownEntities = new Set();
let isFirstCheck = true;
let autoGenHoldDepth = 0;
let deferredAutoGenRefresh = null;
let playerSetupView = null;

/**
 * Resets the session-known tracking state.
 * Called when switching chats or starting a new session.
 */
export function resetAutoGenerationTracking() {
    console.log('[RPG Tracker] resetAutoGenerationTracking called. Clearing knownEntities and resetting isFirstCheck to true.');
    knownEntities.clear();
    isFirstCheck = true;
    deferredAutoGenRefresh = null;
    playerSetupView = null;
}

/**
 * Defer background portrait/location auto-generation while multi-step character
 * creation commits tracker, ST persona, and Player Card revisions.
 */
export function beginAutoGenerationHold() {
    autoGenHoldDepth++;
    // The first automatic scan may run only after setup has filled the tracker.
    // Capture an empty player slot now so that scan cannot mistake the new player for an older one.
    if (!playerSetupView) {
        try {
            const assertCurrent = captureVisualScan();
            if (assertCurrent && !getPlayerNameForPortrait(readVisualState())) playerSetupView = assertCurrent;
        } catch (error) {
            console.warn('[RPG Tracker] Could not inspect the player before character setup:', error);
        }
    }
}

export function endAutoGenerationHold(refresh = null) {
    if (autoGenHoldDepth > 0) autoGenHoldDepth--;
    if (autoGenHoldDepth === 0) {
        const pendingRefresh = deferredAutoGenRefresh || refresh;
        const assertPlayerSetupCurrent = playerSetupView;
        deferredAutoGenRefresh = null;
        playerSetupView = null;
        if (assertPlayerSetupCurrent) {
            try {
                assertPlayerSetupCurrent();
                triggerPlayerPortraitAutoGenIfNeeded(readVisualState(), pendingRefresh);
            } catch (error) {
                if (error.code !== 'CAMPAIGN_CHANGED') console.warn('[RPG Tracker] Could not schedule the new player portrait:', error);
            }
        }
        if (typeof pendingRefresh === 'function') {
            void checkAndTriggerAutoGenerations(pendingRefresh).catch(err => {
                console.warn('[RPG Tracker] Deferred auto-generation check failed:', err);
            });
        }
    }
}

/**
 * Force checks auto-generation for all active party members or enemies, bypassing the newly-added check.
 * Used when the user explicitly enables auto-generation options in the settings panel.
 * @param {function} refresh - callback to refresh the UI
 */
export async function forceCheckAutoGenerations(refresh) {
    const s = readVisualState();
    const assertCurrent = captureVisualScan();
    if (!assertCurrent) return;
    console.log('[RPG Tracker] forceCheckAutoGenerations called. Settings enablePortraits:', s.enablePortraits);
    if (s.enablePortraits === false) return;

    if (s.portraitAutoGenerateParty) {
        const party = getPartyMembers();
        console.log('[RPG Tracker] forceCheckAutoGenerations: checking party:', party);
        for (const name of party) {
            const actorId = findMemoActorId(s.memoActorBindings, name);
            if (actorId) knownEntities.add(actorId);
            if (actorId) triggerBackgroundPortraitGeneration(name, refresh, { kind: 'actor', actorId });
        }
    }

    triggerPlayerPortraitAutoGenIfNeeded(s, refresh);

    if (s.portraitAutoGenerateEnemies) {
        const enemies = getEnemyEntities();
        console.log('[RPG Tracker] forceCheckAutoGenerations: checking enemies:', enemies);
        for (const name of enemies) {
            const actorId = findMemoActorId(s.memoActorBindings, name);
            if (actorId) knownEntities.add(actorId);
            if (actorId) triggerBackgroundPortraitGeneration(name, refresh, { kind: 'actor', actorId });
        }
    }

    if (s.portraitAutoGenerateNpcs && s.npcPortraits !== false) {
        const entries = await readScopedVisualCatalog('NPC');
        assertCurrent();
        for (const entry of entries) {
            knownEntities.add(entry.id);
            triggerBackgroundPortraitGeneration(entry.label, refresh, entry.selector);
        }
    }

    if (s.portraitAutoGenerateLocations && !s.portraitAutoGenerateSceneView && s.locationImages) {
        const locEntries = await loadLocationLorebookEntries();
        assertCurrent();
        for (const entry of locEntries) {
            const path = normalizeLocationPath(entry.label);
            knownEntities.add(entry.id);
            triggerBackgroundLocationGeneration(path, refresh, { selector: entry.selector });
        }
    }
}

/**
 * Checks if auto-generation is enabled and triggers it ONLY for newly added entities (not in knownEntities).
 * @param {function} refresh - callback to refresh the UI when done
 */
export async function checkAndTriggerAutoGenerations(refresh) {
    if (autoGenHoldDepth > 0) {
        deferredAutoGenRefresh = refresh || deferredAutoGenRefresh;
        return;
    }
    const s = readVisualState();
    console.log('[RPG Tracker] checkAndTriggerAutoGenerations invoked. enablePortraits:', s.enablePortraits, 'isFirstCheck:', isFirstCheck);
    if (s.enablePortraits === false) {
        console.log('[RPG Tracker] checkAndTriggerAutoGenerations: enablePortraits is false. Exiting.');
        return;
    }
    const assertCurrent = captureVisualScan();
    if (!assertCurrent) return;

    const currentParty = getPartyMembers();
    const currentEnemies = getEnemyEntities();
    console.log('[RPG Tracker] checkAndTriggerAutoGenerations: currentParty:', currentParty, 'currentEnemies:', currentEnemies);

    const npcEntries = s.portraitAutoGenerateNpcs && s.npcPortraits !== false
        ? await readScopedVisualCatalog('NPC') : [];
    assertCurrent();

    // On initial startup/F5, record all existing entities as already known without generating anything
    if (isFirstCheck) {
        console.log('[RPG Tracker] checkAndTriggerAutoGenerations: isFirstCheck is true. Registering existing entities to knownEntities Set without generating.');
        isFirstCheck = false;
        for (const name of currentParty) {
            const actorId = findMemoActorId(s.memoActorBindings, name);
            if (actorId) knownEntities.add(actorId);
        }
        triggerPlayerPortraitAutoGenIfNeeded(s, refresh, { seedKnownOnly: true });
        for (const name of currentEnemies) {
            const actorId = findMemoActorId(s.memoActorBindings, name);
            if (actorId) knownEntities.add(actorId);
        }
        for (const entry of npcEntries) {
            knownEntities.add(entry.id);
        }
        await checkAndTriggerLocationAutoGenerations(refresh, { isFirstCheck: true });
        console.log('[RPG Tracker] checkAndTriggerAutoGenerations: knownEntities after first check:', Array.from(knownEntities));
        return;
    }

    console.log('[RPG Tracker] checkAndTriggerAutoGenerations: Checking for new entities against known list:', Array.from(knownEntities));

    if (s.portraitAutoGenerateParty) {
        for (const name of currentParty) {
            const key = findMemoActorId(s.memoActorBindings, name);
            if (!key) continue;
            if (!knownEntities.has(key)) {
                console.log('[RPG Tracker] checkAndTriggerAutoGenerations: New party member detected:', name);
                knownEntities.add(key);
                triggerBackgroundPortraitGeneration(name, refresh, { kind: 'actor', actorId: key });
            } else {
                console.log('[RPG Tracker] checkAndTriggerAutoGenerations: Party member already known:', name);
            }
        }
    } else {
        for (const name of currentParty) {
            const actorId = findMemoActorId(s.memoActorBindings, name);
            if (actorId) knownEntities.add(actorId);
        }
    }

    triggerPlayerPortraitAutoGenIfNeeded(s, refresh, { newOnly: true });

    if (s.portraitAutoGenerateEnemies) {
        for (const name of currentEnemies) {
            const key = findMemoActorId(s.memoActorBindings, name);
            if (!key) continue;
            if (!knownEntities.has(key)) {
                console.log('[RPG Tracker] checkAndTriggerAutoGenerations: New enemy detected:', name);
                knownEntities.add(key);
                triggerBackgroundPortraitGeneration(name, refresh, { kind: 'actor', actorId: key });
            } else {
                console.log('[RPG Tracker] checkAndTriggerAutoGenerations: Enemy already known:', name);
            }
        }
    } else {
        for (const name of currentEnemies) {
            const actorId = findMemoActorId(s.memoActorBindings, name);
            if (actorId) knownEntities.add(actorId);
        }
    }

    if (s.portraitAutoGenerateNpcs && s.npcPortraits !== false) {
        for (const entry of npcEntries) {
            const name = entry.label;
            if (!knownEntities.has(entry.id) && !hasPortrait(name, entry.selector, s)) {
                knownEntities.add(entry.id);
                console.log('[RPG Tracker] checkAndTriggerAutoGenerations: NPC has no portrait, triggering generation:', name);
                triggerBackgroundPortraitGeneration(name, refresh, entry.selector);
            } else {
                console.log('[RPG Tracker] checkAndTriggerAutoGenerations: NPC already has portrait, skipping:', name);
            }
        }
    } else {
        for (const entry of npcEntries) {
            knownEntities.add(entry.id);
        }
    }

    await checkAndTriggerLocationAutoGenerations(refresh, { isFirstCheck: false });
}

// ── Location images (hierarchical lore paths) ─────────────────────────────────

/** Normalize a location path to `Segment :: Segment` form. */
export { normalizeLocationPath } from '../../multihog/location-path.js';

/** Build a location path from an array of hierarchy segments. */
export function buildLocationPath(parts) {
    if (!Array.isArray(parts)) return normalizeLocationPath(parts);
    return parts.map(p => String(p || '').trim()).filter(Boolean).join(' :: ');
}

/**
 * Resolve a location image for the exact path only (no parent fallback).
 * @param {string} fullPath
 * @returns {{ src: string, resolvedPath: string }}
 */
export function resolveLocationImageWithMeta(fullPath, entryId = null) {
    const s = readVisualState();
    const norm = normalizeLocationPath(fullPath);
    if (entryId !== null) {
        const record = s.visualReferencesByEntryId?.[entryId];
        return { src: record?.available && record.category === 'LOC' ? resolvePortraitDisplaySrc(record.reference) : '',
            resolvedPath: norm };
    }
    const map = s.customLocationImages || {};
    const src = map[norm] || Object.entries(map).find(([storedPath]) =>
        normalizeLocationPath(storedPath) === norm
    )?.[1];
    return {
        src: src ? resolvePortraitDisplaySrc(src) : '',
        resolvedPath: norm,
    };
}

/** @param {string} normPath Normalized full path */
export function getAncestorLocationPaths(normPath) {
    const parts = normalizeLocationPath(normPath).split(' :: ').filter(Boolean);
    const ancestors = [];
    for (let i = parts.length - 1; i >= 1; i--) {
        ancestors.push(parts.slice(0, i).join(' :: '));
    }
    return ancestors;
}

/** @param {string} path */
export function resolveLocationImage(path) {
    return resolveLocationImageWithMeta(path).src;
}

/** @param {string} path */
export function hasLocationImage(path) {
    return !!resolveLocationImageWithMeta(path).src;
}

/**
 * @param {string} locationPath Full hierarchical path
 * @param {string|null} src Image URL, data URL, managed path, or null to clear
 */
export function captureLocationReferenceEditor(locationPath, selector = null) {
    return createVisualReferenceEditor({ field: 'customLocationImages', key: normalizeLocationPath(locationPath), selector });
}

export async function applyLocationImageData(locationPath, src) {
    return captureLocationReferenceEditor(locationPath).apply(src);
}

/**
 * Pass through location images at native resolution (no forced downscale or re-encode).
 * Name kept for call-site compatibility; previously center-cropped to 16:9 JPEG.
 * @param {string} dataUrl
 * @returns {Promise<string>}
 */
export function scaleImageToLandscape(dataUrl) {
    return Promise.resolve(dataUrl);
}



/**
 * Linked Player Character for the active chat (Campaign Records PC card).
 * @param {object} [settings]
 * @returns {{ name: string, bio: string }|null}
 */
export function getLinkedPlayerCharacter(settings) {
    const s = settings || readVisualState();
    const pc = s.playerCharacter;
    if (!pc) return null;
    const name = String(pc.name || '').trim();
    if (!name) return null;
    return { name, bio: String(pc.bio || '').trim() };
}

/** @param {string} label */
function normalizeCharacterLabel(label) {
    return String(label || '').replace(/\s*\(.*?\)/g, '').trim().toLowerCase();
}



/**
 * Generates an image prompt for a location lorebook entry.
 * Parent locations in the hierarchy are included as visual continuity guides, not substitutes.
 * Always includes recent narrator/story context — location scene art cannot be
 * generated from a location card alone, so this path is not gated by portraitUseStoryLookback.
 * @param {string} locationPath
 * @returns {Promise<string>}
 */
export async function generateLocationImagePrompt(locationPath, context) {
    return generateVisualPrompt('location', locationPath, context);
}

// Immutable IDs own deduplication; labels are presentation-only status metadata.
const activeLocationGenerations = new Map();

/** @param {string} locationPath */
export function isLocationImageGenerating(locationPath) {
    const normPath = normalizeLocationPath(locationPath);
    const chatId = getActiveChatId();
    return !!(chatId && normPath && [...activeLocationGenerations.values()]
        .some(active => active.chatId === chatId && active.path === normPath));
}

/**
 * Background lore-card art only. Scene-art cadence and requests belong to the server.
 * @param {string} locationPath
 * @param {function} refresh
 * @param {{ forceReplace?: boolean, selector?: object }} [opts]
 */
export function triggerBackgroundLocationGeneration(locationPath, refresh, opts = {}) {
    if (readVisualState().portraitAutoGenerateSceneView) return;
    const normPath = normalizeLocationPath(locationPath);
    const chatId = getActiveChatId();
    if (!normPath || !chatId) return;
    const generationKey = chatId + ':' + (opts.selector?.entryId || normPath);
    const forceReplace = !!opts.forceReplace;
    if ((hasLocationImage(normPath) && !forceReplace) || activeLocationGenerations.has(generationKey)) return;
    const assertScanCurrent = captureVisualScan();
    activeLocationGenerations.set(generationKey, { chatId, path: normPath });
    const leaf = normPath.split(' :: ').pop() || normPath;
    imageGenToast('info', (forceReplace ? 'Regenerating' : 'Auto-generating') + ' location image for ' + leaf + '...', 'RPG Tracker');
    enqueueBackgroundVisualGeneration(chatId, async () => {
        try {
            let applied = false;
            for (let attempt = 0; ; attempt++) {
                assertScanCurrent?.();
                if (getActiveChatId() !== chatId || (!forceReplace && hasLocationImage(normPath))) return;
                try {
                    const context = await resolveImageSubjectContext(opts.selector || { kind: 'location', label: normPath });
                    const prompt = await generateLocationImagePrompt(normPath, context);
                    if (!prompt) break;
                    await generatePortraitDirect(prompt, normPath, { context, allowFallback: true });
                    applied = true;
                    break;
                } catch (err) {
                    if (!canRetryBackgroundVisual(err, attempt)) throw err;
                    await waitForRevisionConflictRetry(err, chatId, assertScanCurrent);
                }
            }
            if (!applied) return;
            imageGenToast('success', (forceReplace ? 'Location image regenerated' : 'Location image auto-generated') + ' for ' + leaf + '!', 'RPG Tracker');
            if (typeof refresh === 'function') refresh();
        } catch (err) {
            if (err?.code === 'CAMPAIGN_CHANGED') return;
            console.error('[RPG Tracker] Background location image generation failed:', err);
            toastr.error('Location image generation failed for ' + leaf + ': ' + String(err.message || err).substring(0, 120), 'RPG Tracker');
        } finally {
            activeLocationGenerations.delete(generationKey);
        }
    });
}

/**
 * Load location lorebook entries for auto-generation.
 * @returns {Promise<Array<{id: string, label: string, selector: object}>>}
 */
async function loadLocationLorebookEntries() {
    const s = readVisualState();
    // Real-Time Mode owns location art; skip Lorebook Agent batch generation.
    if (!s.portraitAutoGenerateLocations || s.portraitAutoGenerateSceneView || !s.locationImages) return [];

    return readScopedVisualCatalog('LOC');
}

/**
 * @param {function} refresh
 * @param {{ isFirstCheck?: boolean }} [opts]
 */
export async function checkAndTriggerLocationAutoGenerations(refresh, opts = {}) {
    const s = readVisualState();
    if (s.enablePortraits === false) return;
    // Real-Time Mode: location images are created on Scene View arrival only.
    if (!s.portraitAutoGenerateLocations || s.portraitAutoGenerateSceneView || !s.locationImages) return;
    const assertCurrent = captureVisualScan();
    if (!assertCurrent) return;

    const locEntries = await loadLocationLorebookEntries();
    assertCurrent();
    if (opts.isFirstCheck) {
        for (const entry of locEntries) {
            knownEntities.add(entry.id);
        }
        return;
    }

    for (const entry of locEntries) {
        const path = normalizeLocationPath(entry.label);
        if (!knownEntities.has(entry.id) && !hasLocationImage(path)) {
            knownEntities.add(entry.id);
            triggerBackgroundLocationGeneration(path, refresh, { selector: entry.selector });
        }
    }
}
