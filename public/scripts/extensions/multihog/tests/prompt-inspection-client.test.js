import { expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createPromptInspectionReader } from '../../../prompt-inspection-client.js';

function fixture() {
    const target = { state: 'loaded', chatId: 'chat', revision: 3, loadToken: 'token' }, fence = new AbortController();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ chatId: 'chat', chatRevision: 3, messageId: 'message',
        variantId: 'variant', available: true, messages: [], contributions: [], toolTranscript: [] })));
    const reader = createPromptInspectionReader({ identity: () => target, signal: () => fence.signal, headers: () => ({}), fetchImpl });
    return { target, fence, fetchImpl, reader };
}
it('reads only immutable target IDs and the captured loaded revision', async () => {
    const f = fixture(); await f.reader.read('message');
    expect(JSON.parse(f.fetchImpl.mock.calls[0][1].body)).toEqual({ chatId: 'chat', expectedRevision: 3, loadToken: 'token', messageId: 'message' });
});
it('rejects late results after an in-place navigation or revision change', async () => {
    for (const field of ['chatId', 'revision']) {
        const f = fixture(); let finish;
        f.fetchImpl.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(new Response(JSON.stringify({}))); }));
        const read = f.reader.read('message'); f.target[field] = field === 'revision' ? 4 : 'other'; finish();
        await expect(read).rejects.toMatchObject({ code: 'CHAT_CHANGED' });
    }
});
it('keeps unavailable evidence explicit and rejects another message acknowledgement', async () => {
    const f = fixture(); f.fetchImpl.mockResolvedValueOnce(new Response(JSON.stringify({ chatId: 'chat', chatRevision: 3, messageId: 'message', available: false, reason: 'NOT_RETAINED' })));
    expect(await f.reader.read('message')).toMatchObject({ available: false, reason: 'NOT_RETAINED' });
    await expect(f.reader.read('other-message')).rejects.toThrow('invalid prompt inspection');
});
it('retires browser prompt storage, snapshot writes, deletion listeners and array-index prompt identity', () => {
    const prompt = readFileSync(new URL('../../../itemized-prompts.js', import.meta.url), 'utf8');
    const script = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
    expect(prompt).not.toMatch(/localforage|indexedDB|promptStorage|CHAT_DELETED|GROUP_CHAT_DELETED|itemizedPrompts/);
    expect(script).not.toMatch(/saveItemizedPrompts|loadItemizedPrompts|deleteItemizedPromptForMessage|swapItemizedPrompts|thisPromptBits/);
    expect(script).toContain('bindPromptInspectionControl(messageElement');
    expect(script).toContain('message.is_user ? null : message.message_id');
    expect(prompt).toContain("element.addEventListener('click', action)");
    expect(prompt).not.toContain('$(document)');
    const walk = root => readdirSync(root, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
        ? ['node_modules', 'tests', 'third-party'].includes(entry.name) ? [] : walk(join(root, entry.name))
        : entry.name.endsWith('.js') ? [join(root, entry.name)] : []);
    for (const path of walk(fileURLToPath(new URL('../../../', import.meta.url)))) {
        expect(readFileSync(path, 'utf8'), path).not.toMatch(/\b(?:saveItemizedPrompts|loadItemizedPrompts|deleteItemizedPromptForMessage|swapItemizedPrompts|findItemizedPromptSet|promptItemize)\b/);
    }
});
