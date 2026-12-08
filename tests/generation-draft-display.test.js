import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { createGenerationDraftDisplay } from '../public/scripts/multihog/generation-draft-display.js';

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test('reveals a durable batch over several frames without splitting Unicode code points', () => {
    const display = createGenerationDraftDisplay();
    const render = jest.fn();
    const text = '🙂'.repeat(22);
    display.show('run', text, '', render);
    expect(render).toHaveBeenLastCalledWith('🙂🙂');
    jest.advanceTimersByTime(80);
    expect(render).toHaveBeenLastCalledWith('🙂'.repeat(6));
    jest.runAllTimers();
    expect(render).toHaveBeenLastCalledWith(text);
});

test('extends the visible continuation with new snapshots and cancels frames when reset', () => {
    const display = createGenerationDraftDisplay();
    const render = jest.fn(), newer = jest.fn();
    display.show('run', 'Original text followed by a longer continuation.', 'Original text', render);
    expect(render.mock.lastCall[0]).toMatch(/^Original text /);
    const visible = render.mock.lastCall[0];
    display.show('run', 'Original text followed by a longer continuation. Another sentence.', '', newer);
    expect(newer.mock.lastCall[0].startsWith(visible)).toBe(true);
    display.reset();
    jest.runAllTimers();
    expect(render).toHaveBeenCalledTimes(1);
    expect(newer).toHaveBeenCalledTimes(1);
});
