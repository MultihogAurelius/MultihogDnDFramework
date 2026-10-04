import { buildGenerationProfileDraft } from '../generation-client.js';
import { getRequestHeaders } from '../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../popup.js';
import { deleteGenerationProfile, listGenerationProfiles, saveGenerationProfile, selectableGenerationProfiles } from './generation-profile-client.js';

/** Capture native configuration once. Never switch connections or copy secret values. */
export function captureCurrentGenerationProfile(context) {
    const settings = context.chatCompletionSettings || {};
    const draft = buildGenerationProfileDraft({
        mainApi: context.mainApi, chatCompletionSettings: settings,
        model: context.getChatCompletionModel?.(settings) || '',
    });
    if (!draft) throw new Error('Select a supported Chat Completion connection first.');
    return { ...draft, id: crypto.randomUUID(), expectedRevision: 0 };
}

/** Small first-party profile library; provider/model discovery stays in native Connections. */
export async function showGenerationProfiles() {
    const root = document.createElement('div');
    const title = document.createElement('h3'); title.textContent = 'Saved generation profiles'; root.append(title);
    const note = document.createElement('p');
    note.textContent = 'Configure the provider, model and credentials in API Connections, then save its current configuration here. Profiles are independent SQLite records; only secret references are stored. Old Connection Manager selections are not imported. Select a saved profile explicitly in each agent slot.';
    root.append(note);
    const name = document.createElement('input'); name.className = 'text_pole'; name.placeholder = 'New profile name';
    name.setAttribute('aria-label', 'New profile name'); name.maxLength = 120; root.append(name);
    const save = document.createElement('button'); save.className = 'menu_button'; save.textContent = 'Save current connection'; root.append(save);
    save.style.width = 'auto'; save.style.whiteSpace = 'nowrap';
    const status = document.createElement('p'); root.append(status);
    const list = document.createElement('div'); root.append(list);
    let pendingCreate = null;
    const headers = () => ({ headers: getRequestHeaders() });
    async function mutate(button, operation) {
        button.disabled = true;
        try {
            if (!await operation()) return;
            status.textContent = 'Profile library updated. Agent profile lists refresh when opened.';
            await refresh();
        } catch (error) {
            status.textContent = error.code === 'REVISION_CONFLICT'
                ? 'The profile changed elsewhere. Refresh the library before editing it again.' : error.message;
        } finally { button.disabled = false; }
    }
    function action(row, label, handler) {
        const button = document.createElement('button'); button.className = 'menu_button'; button.textContent = label;
        button.style.width = 'auto'; button.style.whiteSpace = 'nowrap';
        button.addEventListener('click', () => { void mutate(button, () => handler(button)); }); row.append(button);
    }
    async function refresh() {
        const profiles = selectableGenerationProfiles(await listGenerationProfiles(headers()));
        list.replaceChildren();
        for (const profile of profiles) {
            const row = document.createElement('div');
            const summary = document.createElement('p');
            summary.textContent = `${profile.name} — ${profile.provider} / ${profile.config.model || '(no model)'} (revision ${profile.revision})`;
            row.append(summary);
            action(row, 'Rename', async () => {
                const value = await callGenericPopup('Rename this saved profile', POPUP_TYPE.INPUT, profile.name);
                if (!value || !String(value).trim()) return;
                return saveGenerationProfile({ ...profile, name: String(value).trim(), expectedRevision: profile.revision }, headers());
            });
            action(row, 'Replace with current connection', async () => {
                const confirmed = await callGenericPopup('Replace this profile’s provider and settings with the current API connection? Agents selecting its ID will use the new configuration on their next run.', POPUP_TYPE.CONFIRM);
                if (!confirmed) return;
                const draft = captureCurrentGenerationProfile(SillyTavern.getContext());
                return saveGenerationProfile({ ...draft, id: profile.id, name: profile.name, expectedRevision: profile.revision }, headers());
            });
            action(row, 'Delete', async () => {
                const confirmed = await callGenericPopup('Delete this saved profile? Agents selecting it will report an unavailable profile until you choose another. Queued runs retain their snapshots.', POPUP_TYPE.CONFIRM);
                if (confirmed) return deleteGenerationProfile(profile, headers());
            });
            list.append(row);
        }
        if (!profiles.length) { const empty = document.createElement('p'); empty.textContent = 'No saved profiles yet.'; list.append(empty); }
    }
    save.addEventListener('click', async () => {
        if (!name.value.trim()) { status.textContent = 'Enter a profile name first.'; return; }
        if (pendingCreate && pendingCreate.name !== name.value.trim()) {
            status.textContent = 'Refresh the library to resolve the previous save before creating a different profile.'; return;
        }
        save.disabled = true;
        try {
            pendingCreate ||= { ...captureCurrentGenerationProfile(SillyTavern.getContext()),
                name: name.value.trim(), mutationId: crypto.randomUUID() };
            await saveGenerationProfile(pendingCreate, headers());
            pendingCreate = null;
            status.textContent = 'Profile saved. Agent profile lists refresh when opened.';
            name.value = ''; await refresh();
        } catch (error) { status.textContent = error.message; }
        finally { save.disabled = false; }
    });
    const reload = document.createElement('button'); reload.className = 'menu_button'; reload.textContent = 'Refresh library';
    reload.style.width = 'auto'; reload.style.whiteSpace = 'nowrap';
    reload.addEventListener('click', async () => {
        reload.disabled = true;
        try {
            await refresh(); pendingCreate = null; status.textContent = '';
        } catch (error) { status.textContent = error.message; }
        finally { reload.disabled = false; }
    });
    root.append(reload);
    try { await refresh(); } catch (error) { status.textContent = error.message; }
    await callGenericPopup(root, POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close' });
}
