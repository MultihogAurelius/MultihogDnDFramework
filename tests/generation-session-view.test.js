import { describe, expect, jest, test } from '@jest/globals';
import { renderGenerationStatus } from '../public/scripts/multihog/generation-session-view.js';

/** Tiny DOM interface double: records text nodes and callbacks, without parsing trusted/untrusted HTML. */
function element(document) {
    return { ownerDocument: document, children: [], hidden: true, dataset: {},
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren: jest.fn(function () { this.children = []; }),
        addEventListener(type, handler) { this[type] = handler; } };
}
function region() { const document = { createElement: () => element(document) }; return element(document); }
describe('actionable generation status region', () => {
    test('failures are literal text and Retry/Continue are accessible native buttons', () => {
        const container = region(), action = jest.fn();
        renderGenerationStatus(container, { kind: 'blocked', text: 'Reply saved; blocked.',
            failures: [{ kind: 'lorebook-agent', message: '<img src=x onerror=alert(1)>' }],
            actions: ['retry', 'continue-stale'] }, action);
        expect(container.hidden).toBe(false);
        expect(container.dataset.status).toBe('blocked');
        expect(container.children[1].children[0].textContent).toBe('lorebook-agent: <img src=x onerror=alert(1)>');
        const buttons = container.children[2].children;
        expect(buttons.map(button => [button.type, button.textContent])).toEqual([
            ['button', 'Retry failed jobs'], ['button', 'Continue with stale state'],
        ]);
        buttons[0].click(); expect(action).toHaveBeenCalledWith('retry');
    });
    test('unchanged snapshots preserve focused controls; pending actions disable them; idle hides the region', () => {
        const container = region(), action = jest.fn();
        const state = { kind: 'connection-error', text: 'Offline', actions: ['reconnect'] };
        renderGenerationStatus(container, state, action);
        const button = container.children[1].children[0];
        renderGenerationStatus(container, { ...state }, action);
        expect(container.replaceChildren).toHaveBeenCalledTimes(1);
        expect(container.children[1].children[0]).toBe(button);
        renderGenerationStatus(container, { ...state, disabled: true }, action);
        expect(container.children[1].children[0].disabled).toBe(true);
        renderGenerationStatus(container, { kind: 'idle', actions: [] }, action);
        expect(container.hidden).toBe(true); expect(container.children).toEqual([]);
    });
    test('uses custom stop labels for rebuild and post-turn controls', () => {
        const container = region(), action = jest.fn();
        renderGenerationStatus(container, { kind: 'working', text: 'Rebuilding campaign state: 36 required jobs remain.',
            actions: ['stop'], stopLabel: 'Stop rebuild' }, action);
        const button = container.children[1].children[0];
        expect(button.textContent).toBe('Stop rebuild');
        button.click();
        expect(action).toHaveBeenCalledWith('stop');
    });
});
