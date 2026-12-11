import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), prompt: vi.fn(), generate: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../../../popup.js', () => ({}));
vi.mock('../../../secrets.js', () => ({}));
vi.mock('../../../chat-state-client.js', () => ({
    getChatIdentity: () => ({ state: 'loaded', chatId: 'campaign', revision: 1 }),
    getChatViewSignal: () => new AbortController().signal,
}));
vi.mock('../../../multihog/visual-state.js', () => ({ readVisualState: () => ({ hideImageGenToasts: true }) }));
vi.mock('../../../multihog/visual-catalog.js', () => ({ captureVisualScan: () => undefined }));
vi.mock('../../../multihog/visual-subject-client.js', () => ({ resolveImageSubjectContext: mocks.inspect }));
vi.mock('../../../multihog/portrait-generation-client.js', () => ({ generateVisualPrompt: mocks.prompt }));
vi.mock('../../../multihog/image-generation-client.js', () => ({ runImageGeneration: mocks.generate }));
vi.mock('../../../multihog/visual-reference-editor.js', () => ({}));
vi.mock('../../../multihog/visual-preferences.js', () => ({}));
vi.mock('../src/state/sqlite-state-store.js', () => ({ refreshDatabaseCampaign: vi.fn() }));
vi.mock('../src/state/player-identity.js', () => ({}));
vi.mock('../renderer.js', () => ({}));
vi.mock('../memo-processor.js', () => ({}));
vi.mock('../portrait-storage.js', () => ({ lookupCustomPortraitSrc: () => '' }));

import { triggerBackgroundPortraitGeneration } from '../portraits.js';

afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it.each([false, true])('retries a subject conflict only before an image job exists (queued: %s)', async queued => {
    vi.stubGlobal('toastr', { error: vi.fn() });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const name = 'Grave-Robber Skulker B';
    const selector = { kind: 'actor', actorId: 'skulker-id' };
    const context = checksum => ({
        chatId: 'campaign', source: 'native', target: { subjectId: 'skulker-subject', subjectChecksum: checksum },
    });
    mocks.inspect.mockResolvedValueOnce(context('old')).mockResolvedValueOnce(context('new'));
    mocks.prompt.mockResolvedValueOnce('old prompt').mockResolvedValueOnce('new prompt');
    mocks.generate.mockRejectedValueOnce(Object.assign(new Error('The visual subject changed after inspection.'), {
        code: 'IMAGE_SUBJECT_CONFLICT', ...(queued ? { jobId: 'existing-job' } : { status: 409 }),
    })).mockResolvedValueOnce({ output: { reference: '/image.png' } });
    const refresh = vi.fn();

    triggerBackgroundPortraitGeneration(name, refresh, selector);
    await vi.waitFor(() => {
        if (queued) expect(console.error).toHaveBeenCalled();
        else expect(refresh).toHaveBeenCalledOnce();
    });

    expect(mocks.inspect.mock.calls).toEqual(queued ? [[selector]] : [[selector], [selector]]);
    expect(mocks.generate.mock.calls.map(([request]) => [request.prompt, request.target.subjectChecksum]))
        .toEqual(queued ? [['old prompt', 'old']] : [['old prompt', 'old'], ['new prompt', 'new']]);
});
