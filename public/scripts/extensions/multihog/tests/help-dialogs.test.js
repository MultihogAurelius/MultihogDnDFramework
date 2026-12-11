import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const confirm = vi.hoisted(() => vi.fn());
vi.mock('../../../popup.js', () => ({ Popup: { show: { confirm } }, POPUP_TYPE: { CONFIRM: 2 }, PopupUtils: {} }));
import { bindSettingsHelpIcons, showComponentsExplanation, showLorebookAgentDocumentation,
    showNarrativePacingExplanation, showQuestsHardcoreExplanation, showRngExplanation,
    showSettingsHelpPopup } from '../../../multihog/help-dialogs.js';

afterEach(() => { confirm.mockReset(); });

it.each([
    [showRngExplanation, 'RNG Systems Explained', 'RollTheDice'],
    [showNarrativePacingExplanation, 'Narrative Pacing Explained', 'High-Agency Mode'],
    [showQuestsHardcoreExplanation, 'Quest Mechanics Explained', 'Deadlines'],
    [showComponentsExplanation, 'Components Explained', 'Benched Party'],
    [showLorebookAgentDocumentation, 'Lorebook Agent Documentation', 'campaign-local'],
])('opens the native help popup without an initialized extension context: %s', async (show, title, content) => {
    await show();
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0][0]).toContain(title);
    expect(confirm.mock.calls[0][1]).toContain(content);
    expect(confirm.mock.calls[0][2]).toMatchObject({ okButton: 'Got it', cancelButton: false, allowVerticalScrolling: true });
});

it('escapes tooltip text and waits for dismissal without opening blank help', async () => {
    await showSettingsHelpPopup('  '); expect(confirm).not.toHaveBeenCalled();
    let dismiss;
    confirm.mockReturnValue(new Promise(resolve => { dismiss = resolve; }));
    let closed = false;
    const pending = showSettingsHelpPopup('<img src=x>\nSecond line').then(() => { closed = true; });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(confirm.mock.calls[0][1]).toContain('&lt;img src=x&gt;<br>Second line');
    expect(confirm.mock.calls[0][1]).not.toContain('<img');
    expect(closed).toBe(false); dismiss(); await pending; expect(closed).toBe(true);
});

it('binds accessible help once and consumes help activation without toggling the enclosing setting', async () => {
    const handlers = {}, attributes = {};
    const icon = { setAttribute: (key, value) => { attributes[key] = value; }, getAttribute: () => 'Field help' };
    const container = { dataset: {}, querySelectorAll: () => [icon], addEventListener: (name, handler) => { handlers[name] = handler; } };
    bindSettingsHelpIcons(container); bindSettingsHelpIcons(container);
    expect(attributes).toMatchObject({ role: 'button', tabindex: '0', 'aria-label': 'Show help' });
    const event = { target: { closest: () => icon }, key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    handlers.keydown(event); expect(confirm).not.toHaveBeenCalled();
    event.key = 'Enter'; handlers.keydown(event);
    expect(event.preventDefault).toHaveBeenCalledOnce(); expect(event.stopPropagation).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(confirm.mock.calls[0][1]).toContain('Field help');
});

it('keeps help outside the entrypoint and runtime action registry', () => {
    const service = readFileSync(new URL('../../../multihog/help-dialogs.js', import.meta.url), 'utf8');
    const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(service).not.toMatch(/SillyTavern\.getContext|getRuntimeActions|runtimeState|saveSettings|localStorage/);
    expect(entry).not.toMatch(/async function show(?:Rng|NarrativePacing|QuestsHardcore|Components|SettingsHelp|LorebookAgent)/);
});
