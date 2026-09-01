import { beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => vi.resetModules());

describe('core chat submission service', () => {
    it('fails closed before the core controller is ready', async () => {
        const { submitUserMessage } = await import('../../../chat-submission-service.js');
        await expect(submitUserMessage('Hello')).rejects.toThrow('not ready');
    });

    it('passes an explicit message and source to the registered controller', async () => {
        const { registerUserMessageSubmitter, submitUserMessage } = await import('../../../chat-submission-service.js');
        const handler = vi.fn(async request => ({ accepted: request.text }));
        const dispose = registerUserMessageSubmitter(handler);
        await expect(submitUserMessage('Open the door.', { source: 'multihog:test' }))
            .resolves.toEqual({ accepted: 'Open the door.' });
        expect(handler).toHaveBeenCalledWith({ text: 'Open the door.', source: 'multihog:test' });
        dispose();
        await expect(submitUserMessage('Again')).rejects.toThrow('not ready');
    });
});
