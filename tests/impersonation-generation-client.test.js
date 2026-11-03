import { expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import { generateImpersonation } from '../public/scripts/multihog/impersonation-generation-client.js';

const context = { chat: { chatId: 'chat-a', revision: 4 }, globalView: { revision: 2 }, campaignView: { revision: 3 } };
const defaults = () => ({ prefix: 'I ask ', capture: () => context, assertContext: jest.fn(),
    resolveProfile: async () => ({ id: 'profile-a', revision: 1 }), run: jest.fn(async () => ({ output: { content: 'I ask Sera.' } })) });
test('sends only a typed prefix and inspected revisions, never browser prompts or transcripts', async () => {
    const options = defaults();
    await expect(generateImpersonation(options)).resolves.toBe('I ask Sera.');
    expect(options.run).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'chat-a', expectedChatRevision: 4,
        expectedGlobalRevision: 2, expectedCampaignRevision: 3, intent: { kind: 'chat-impersonation', prefix: 'I ask ' } }));
    expect(options.run.mock.calls[0][0]).not.toHaveProperty('messages');
    expect(options.assertContext).toHaveBeenCalledTimes(2);
});
test('navigation/revision changes reject a late suggestion', async () => {
    const options = defaults();
    options.assertContext.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('changed'); });
    await expect(generateImpersonation(options)).rejects.toThrow('changed');
});
test('failed load, cancellation, empty output, and unsupported options fail closed', async () => {
    const controller = new AbortController(); controller.abort();
    for (const override of [{ capture: () => ({}) }, { signal: controller.signal },
        { run: async () => ({ output: {} }) }, { options: { quiet_prompt: 'forged prompt' } }]) {
        await expect(generateImpersonation({ ...defaults(), ...override })).rejects.toThrow();
    }
});
test('core impersonation bypasses browser generation and the menu no longer pre-locks it', () => {
    const source = fs.readFileSync(new URL('../public/script.js', import.meta.url), 'utf8');
    const start = source.indexOf('export async function Generate(');
    expect(source.indexOf('return submitServerImpersonation(', start)).toBeLessThan(source.indexOf("console.log('Generate entered')", start));
    const menu = source.slice(source.indexOf("id == 'option_impersonate'"), source.indexOf("id == 'option_continue'"));
    expect(menu).not.toContain('is_send_press = true');
});
