import { Popup, POPUP_RESULT } from '../popup.js';
import { appStateClient } from '../app-state-client.js';
import { createPromptReleaseController } from './prompt-release-controller.js';
import { PROMPT_DEFAULTS_CATEGORIES, PROMPT_DEFAULTS_CATEGORY_LABELS } from '../extensions/multihog/src/state/factory-and-diff.js';
import { isDatabaseCampaignActive, readStateComponent } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { getChatIdentity } from '../chat-state-client.js';
import { refreshNativeAgentConfiguration } from './native-agent-configuration.js';
import { refreshPromptConfigurationViews } from './prompt-configuration-views.js';
import { FULL_REVIEW_STATE_SYSTEM_PROMPT, FULL_REVIEW_USER_PROMPT_SUFFIX } from '../extensions/multihog/src/state/defaults.js';

/** Popup-local listeners, installed synchronously on open; no delayed DOM rebinding. */
export async function choosePromptRelease(view, { show = Popup.show.confirm, document = globalThis.document } = {}) {
    const selected = new Set(view.changedCategories); let autoUpdate = false;
    const rows = PROMPT_DEFAULTS_CATEGORIES.map(category => `<label style="display:block"><input type="checkbox" data-prompt-category="${category}" ${selected.has(category) ? 'checked' : ''}> ${PROMPT_DEFAULTS_CATEGORY_LABELS[category]}</label>`).join('');
    const result = await show('Prompt Defaults Updated', `<div style="text-align:left">
        <p>Update Changed Prompts replaces only changed shipped categories. Update Selected uses your choices below. Keep Custom leaves all prompts untouched.</p>
        ${rows}<hr><label><input type="checkbox" data-prompt-all ${selected.size === PROMPT_DEFAULTS_CATEGORIES.length ? 'checked' : ''}> Select all categories</label>
        <br><label><input type="checkbox" data-prompt-auto> Always update everything automatically</label></div>`, {
        okButton: 'Update Changed Prompts', cancelButton: 'Keep Custom — leave prompts untouched', wide: true,
        customButtons: [{ text: 'Update Selected', result: POPUP_RESULT.CUSTOM2 }, { text: 'Save as Cartridge & Update All', result: POPUP_RESULT.CUSTOM1 }],
        onOpen(popup) {
            popup.okButton?.classList?.add('rt-prompt-upgrade-ok');
            const root = popup.content || document, all = root.querySelector('[data-prompt-all]');
            const boxes = [...root.querySelectorAll('[data-prompt-category]')];
            for (const box of boxes) box.addEventListener('change', () => {
                if (box.checked) selected.add(box.dataset.promptCategory); else selected.delete(box.dataset.promptCategory);
                all.checked = boxes.every(box => box.checked);
            });
            all?.addEventListener('change', () => { selected.clear(); for (const box of boxes) { box.checked = all.checked; if (all.checked) selected.add(box.dataset.promptCategory); } });
            root.querySelector('[data-prompt-auto]')?.addEventListener('change', event => { autoUpdate = event.target.checked; });
        },
    });
    if (result === null || result === undefined) return null;
    return { categories: result === POPUP_RESULT.AFFIRMATIVE ? [...view.changedCategories]
        : result === POPUP_RESULT.CUSTOM1 ? [...PROMPT_DEFAULTS_CATEGORIES] : result === POPUP_RESULT.CUSTOM2 ? [...selected] : [],
    ...(autoUpdate ? { autoUpdate: true } : {}), saveCartridge: result === POPUP_RESULT.CUSTOM1 };
}

const promptInputs = {
    routerSystemPromptTemplate: 'rpg_tracker_router_prompt', routerAgentSharedContextTemplate: 'rpg_tracker_router_agent_context',
    routerCombatProfileGuidanceAgentTemplate: 'rpg_tracker_router_combat_guidance_agent', routerRelSectionAgentTemplate: 'rpg_tracker_router_rel_section_agent',
    routerAutoPassRestrictionTemplate: 'rpg_tracker_router_auto_pass_restriction', routerManualPassRestrictionTemplate: 'rpg_tracker_router_manual_pass_restriction',
    routerExistingNpcNudgeTemplate: 'rpg_tracker_router_existing_npc_nudge',
};
export function renderPromptReleaseUi(root = globalThis.document) {
    const global = readStateComponent('global-config', { fields: ['customSysprompt', 'autoResetPromptsOnUpdate', 'fullReviewStateMode', ...Object.keys(promptInputs)] }).value;
    for (const [key, id] of Object.entries(promptInputs)) { const input = root.getElementById(id); if (input) input.value = global[key] || ''; }
    for (const [key, id] of [['customSysprompt', 'rpg_tracker_custom_sysprompt'], ['autoResetPromptsOnUpdate', 'rpg_tracker_auto_reset_prompts']]) {
        const input = root.getElementById(id); if (input) input.checked = Boolean(global[key]);
    }
    const config = root.getElementById('rpg_narrator_config_block'); if (config) config.style.display = global.customSysprompt ? 'none' : '';
    const chat = getChatIdentity();
    if (chat.state === 'loaded' && isDatabaseCampaignActive(chat.chatId)) {
        const campaign = readStateComponent('campaign-config', { chatId: chat.chatId, fields: ['systemPromptTemplate', 'userPromptSuffix'] });
        if (campaign.scopeId !== chat.chatId) throw new Error('The prompt campaign is not loaded.');
        for (const [id, value] of [['rpg_tracker_core_prompt', global.fullReviewStateMode ? FULL_REVIEW_STATE_SYSTEM_PROMPT : campaign.value.systemPromptTemplate],
            ['rpg_tracker_user_prompt_suffix', global.fullReviewStateMode ? FULL_REVIEW_USER_PROMPT_SUFFIX : campaign.value.userPromptSuffix]]) {
            const input = root.getElementById(id); if (input) input.value = value || '';
        }
    }
    refreshNativeAgentConfiguration(root);
    refreshPromptConfigurationViews(root);
}

const bindings = new WeakMap();
export function installPromptReleaseUpdates(root = globalThis.document, { create = createPromptReleaseController,
    ready = callback => appStateClient.onStartupReady(callback), render = () => renderPromptReleaseUi(root),
    report = error => globalThis.toastr?.error(error.message, 'Prompt update was not acknowledged'),
    reportCampaignRequired = () => globalThis.toastr?.info('Open a campaign, then review the pending prompt update.', 'Prompt Defaults'),
    notify = result => globalThis.toastr?.success(result.categories.length ? `Updated ${result.categories.length} prompt categories.` : 'Kept custom prompts unchanged.', 'Prompt Defaults'),
    choose = choosePromptRelease, saveCartridge,
} = {}) {
    const button = root.getElementById('rpg_tracker_btn_upgrade_changed_prompts');
    if (bindings.has(root)) return bindings.get(root);
    const onPending = pending => { if (button) { button.style.display = pending ? '' : 'none'; button.classList.toggle('rt-prompt-upgrade-pending', pending); button.setAttribute('aria-hidden', pending ? 'false' : 'true'); } };
    const controller = create({ choose, saveCartridge, onPending, onSaved: (result, { startup, reviewed } = {}) => { render(); if (!startup || reviewed || result.categories.length) notify(result); } });
    const failed = error => { onPending(true); report(error); };
    const review = () => {
        void controller.review().then(result => { if (result?.campaignRequired) reportCampaignRequired(); }).catch(failed);
    };
    button?.addEventListener('click', review);
    const startup = new Promise(resolve => {
        ready(() => { void controller.startup().catch(failed).finally(resolve); });
    });
    const record = { controller, startup, dispose() { button?.removeEventListener('click', review); bindings.delete(root); } };
    bindings.set(root, record); return record;
}
