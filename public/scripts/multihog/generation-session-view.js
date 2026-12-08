const labels = Object.freeze({ retry: 'Retry failed jobs', 'continue-stale': 'Continue with stale state',
    reconnect: 'Reconnect', stop: 'Stop this turn' });
const rendered = new WeakMap();

/** Only text nodes enter this region; provider errors are not trusted markup. */
export function renderGenerationStatus(container, status, onAction) {
    if (!container) return;
    const key = JSON.stringify(status);
    if (rendered.get(container) === key) return;
    rendered.set(container, key);
    container.hidden = status.kind === 'idle';
    container.dataset.status = status.kind;
    container.replaceChildren();
    if (container.hidden) return;
    const document = container.ownerDocument;
    if (status.icon) {
        const icon = document.createElement('i');
        icon.className = `fa-solid ${status.icon} fa-fw`;
        icon.setAttribute('aria-hidden', 'true');
        container.append(icon, document.createTextNode(' '));
    }
    const text = document.createElement('span');
    text.textContent = status.text;
    container.append(text);
    if (status.failures?.length) {
        const list = document.createElement('ul');
        for (const failure of status.failures) {
            const item = document.createElement('li');
            item.textContent = `${failure.kind}: ${String(failure.message).slice(0, 600)}`;
            list.append(item);
        }
        container.append(list);
    }
    const actions = document.createElement('div');
    actions.className = 'generation-session-actions';
    for (const action of status.actions || []) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'menu_button';
        button.textContent = (action === 'stop' && status.stopLabel) || labels[action]; button.disabled = Boolean(status.disabled);
        button.addEventListener('click', () => { void onAction(action); });
        actions.append(button);
    }
    container.append(actions);
}
