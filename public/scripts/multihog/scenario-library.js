import { generateUuid } from './uuid.js';
import { appStateClient } from '../app-state-client.js';
import { t } from '../i18n.js';
import { POPUP_RESULT, POPUP_TYPE, Popup } from '../popup.js';
import { renderTemplateAsync } from '../templates.js';
import { scenarioContext } from './scenario-context.js';

async function libraryRequest(action, body = {}) {
    const response = await appStateClient.post('/api/app-state/scenario-library/' + action, body);
    const result = await response.json().catch(() => null);
    if (response.status === 409) throw new Error(t`The Scenario Library changed. Reopen it to load the latest version.`);
    if (!response.ok || !result) throw new Error(result?.error || t`The Scenario Library could not be reached.`);
    return result;
}

async function editScenario(library, { draft = {}, existing = null } = {}) {
    const id = existing?.id ?? generateUuid();
    const popup = new Popup(await renderTemplateAsync('scenarioEditor'), POPUP_TYPE.CONFIRM, '', {
        okButton: t`Save`,
        wide: true,
        leftAlign: true,
        customButtons: existing ? [{ text: t`Delete`, result: POPUP_RESULT.CUSTOM1 }] : [],
        onClosing: save,
    });
    const title = popup.content.querySelector('[data-title]');
    const context = popup.content.querySelector('[data-scenario-context]');
    const status = popup.content.querySelector('[data-scenario-error]');
    title.value = draft.title ?? '';
    context.value = scenarioContext(draft);
    let saving = false;
    let pending;
    let selection;

    async function save(dialog) {
        if (saving) return false;
        const deleting = dialog.result === POPUP_RESULT.CUSTOM1;
        if (!deleting && dialog.result !== POPUP_RESULT.AFFIRMATIVE) return true;
        const scenario = { id, title: title.value.trim(), context: context.value.trim() };
        if (!deleting && (!scenario.title || !scenario.context)) {
            status.textContent = t`Enter a title and some initial scenario or lore.`;
            (scenario.title ? context : title).focus();
            return false;
        }

        saving = true;
        status.textContent = '';
        try {
            if (deleting && !await Popup.show.confirm(t`Delete scenario?`, t`Existing chats keep their copies.`, { okButton: t`Delete` })) return false;
            if (!appStateClient.writable) throw new Error(t`The database is currently unavailable for saving.`);
            const value = library.scenarios.filter(item => item.id !== id);
            if (!deleting) value.push(scenario);
            // Older running servers require an openingScene string on every library entry.
            const wireValue = value.map(item => ({ openingScene: '', ...item }));
            const payload = JSON.stringify(wireValue);
            if (pending?.payload !== payload) pending = { payload, mutationId: generateUuid() };
            const result = await libraryRequest('save', { value: wireValue, expectedRevision: library.revision, mutationId: pending.mutationId });
            Object.assign(library, { scenarios: value, revision: result.revision });
            selection = deleting ? 'none' : id;
            return true;
        } catch (error) {
            status.textContent = error.message;
            return false;
        } finally {
            saving = false;
        }
    }

    await popup.show();
    return selection;
}

export async function saveLegacyFieldsAsScenario(draft) {
    return await editScenario(await libraryRequest('get'), { draft });
}

export async function chooseChatScenario({ current, hasLegacyOpening, apply }) {
    let applying = false;
    const popup = new Popup(await renderTemplateAsync('scenarioPicker', { hasLegacyOpening }), POPUP_TYPE.CONFIRM, '', {
        okButton: t`Apply`,
        leftAlign: true,
        async onClosing(dialog) {
            if (applying) return false;
            if (dialog.result !== POPUP_RESULT.AFFIRMATIVE) return true;
            applying = true;
            try {
                const scenario = select.value === 'chat-copy' ? current
                    : select.value === 'legacy' ? { legacy: true } : selectedScenario() ?? null;
                await apply(scenario);
                return true;
            } catch (error) {
                status.textContent = error.message;
                return false;
            } finally {
                applying = false;
            }
        },
    });
    const select = popup.content.querySelector('#chat-scenario-choice');
    const choices = select.querySelector('optgroup');
    const createButton = popup.content.querySelector('[data-new-scenario]');
    const editButton = popup.content.querySelector('[data-edit-scenario]');
    const status = popup.content.querySelector('[data-scenario-error]');
    let library = { scenarios: [], revision: 0 };
    const selectedScenario = () => library.scenarios.find(scenario => scenario.id === select.value);

    function render(selection) {
        const sorted = library.scenarios.slice().sort((a, b) => a.title.localeCompare(b.title));
        const options = sorted.map(({ title, id }) => new Option(title, id));
        if (current?.id) options.unshift(new Option(t`${current.title} (current chat)`, 'chat-copy'));
        choices.replaceChildren(...options);
        select.value = Array.from(select.options).some(option => option.value === selection) ? selection : 'none';
        editButton.disabled = !selectedScenario();
    }

    try {
        library = await libraryRequest('get');
    } catch (error) {
        status.textContent = error.message;
        createButton.disabled = true;
    }
    render(current?.legacy ? 'legacy' : current?.id ? 'chat-copy' : 'none');

    async function openEditor(existing) {
        createButton.disabled = true;
        editButton.disabled = true;
        try {
            const selection = await editScenario(library, { draft: existing ?? {}, existing });
            if (selection !== undefined) render(selection);
        } catch (error) {
            status.textContent = error.message;
        } finally {
            createButton.disabled = false;
            editButton.disabled = !selectedScenario();
        }
    }

    select.addEventListener('change', () => { editButton.disabled = !selectedScenario(); });
    createButton.addEventListener('click', () => openEditor(null));
    editButton.addEventListener('click', () => openEditor(selectedScenario()));
    await popup.show();
}
