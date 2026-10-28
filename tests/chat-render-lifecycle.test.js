import { jest, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';

// Execute the actual core entry point with only its external collaborators supplied.
const source = readFileSync(new URL('../public/script.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('export async function printMessages()');
const implementation = source.slice(start, source.indexOf('\n}', start) + 2).replace('export ', '');
function fixture({ ready = async () => {}, aborted = false } = {}) {
    const signal = { aborted }, identity = { state: 'loaded', chatId: 'chat-a', revision: 7 };
    const notify = jest.fn(ready), render = jest.fn(async () => {}), scroll = jest.fn(), media = jest.fn();
    const dependencies = { getChatViewSignal: () => signal, getChatIdentity: () => identity, notifyFirstPartyChatOpened: notify,
        power_user: {}, chat: [{ mes: 'Committed text' }], chatElement: { append: jest.fn() }, redisplayChat: render,
        scrollChatToBottom: scroll, delay: async () => {}, debounce_timeout: { short: 0 }, scrollOnMediaLoad: media };
    const print = new Function(...Object.keys(dependencies), `${implementation}; return printMessages;`)(...Object.values(dependencies));
    return { print, signal, identity, notify, render, scroll, media };
}
test('core rendering waits for campaign adoption before invoking message renderers', async () => {
    let finish;
    const f = fixture({ ready: () => new Promise(resolve => { finish = resolve; }) });
    const pending = f.print();
    expect(f.notify).toHaveBeenCalledWith(f.identity);
    expect(f.render).not.toHaveBeenCalled();
    finish(); await pending;
    expect(f.render).toHaveBeenCalledTimes(1);
    expect(f.render).toHaveBeenCalledWith({ startIndex: 0, fade: false });
    expect(f.scroll).toHaveBeenCalledTimes(1);
});
test('failed campaign loading never renders against previous campaign state', async () => {
    const f = fixture({ ready: async () => { throw new Error('Campaign unavailable'); } });
    await expect(f.print()).rejects.toThrow('Campaign unavailable');
    expect(f.render).not.toHaveBeenCalled(); expect(f.scroll).not.toHaveBeenCalled();
});
test('navigation while awaiting campaign adoption cancels the obsolete render', async () => {
    let finish;
    const f = fixture({ ready: () => new Promise(resolve => { finish = resolve; }) });
    const pending = f.print(); f.signal.aborted = true; finish(); await pending;
    expect(f.render).not.toHaveBeenCalled(); expect(f.scroll).not.toHaveBeenCalled();
});
test('the unloaded welcome view also passes its explicit identity through the lifecycle', async () => {
    const f = fixture(); f.identity.state = 'unloaded'; f.identity.chatId = null;
    await f.print(); expect(f.notify).toHaveBeenCalledWith(f.identity); expect(f.render).toHaveBeenCalledTimes(1);
});
