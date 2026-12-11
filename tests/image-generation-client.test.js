import { describe, expect, jest, test } from '@jest/globals';
import { controlImageJob, listImageJobs, runImageGeneration, triggerCurrentSceneArt } from '../public/scripts/multihog/image-generation-client.js';
import { registerCsrfTokenSource } from '../public/scripts/multihog/api-fetch.js';

registerCsrfTokenSource(() => ({ 'X-CSRF-Token': 'test-token' }));

const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const target = { subjectId: '8a74441a-900f-4a74-8cce-035f8e07e2f4', subjectChecksum: 'a'.repeat(64) };
describe('first-party image job client', () => {
    test('sends only its captured target and returns a managed reference', async () => {
        const fetchImpl = jest.fn()
            .mockResolvedValueOnce(reply({ jobId: 'job', revision: 1 }))
            .mockResolvedValueOnce(reply({ id: 'job', revision: 2, status: 'succeeded', output: { reference: '/api/multihog/images/media/hash' } }));
        const result = await runImageGeneration({ prompt: 'Portrait', chatId: 'original', expectedChatRevision: 8,
            expectedVisualRevision: 2, target, mutationId: 'queue', fetchImpl });
        expect(result.output.reference).toBe('/api/multihog/images/media/hash');
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({ chatId: 'original', expectedChatRevision: 8,
            expectedVisualRevision: 2, target, mutationId: 'queue' });
    });
    test('rejects name-only or forged targets before making any request', async () => {
        const fetchImpl = jest.fn();
        for (const invalid of [{ field: 'customPortraits', key: 'Sera' }, { ...target, key: 'Sera' }, { ...target, subjectId: 'Sera' }]) {
            await expect(runImageGeneration({ target: invalid, fetchImpl })).rejects.toMatchObject({ code: 'IMMUTABLE_IMAGE_TARGET_REQUIRED' });
        }
        expect(fetchImpl).not.toHaveBeenCalled();
    });
    test('cancelled before queueing sends no request', async () => {
        const controller = new AbortController(); controller.abort();
        const fetchImpl = jest.fn();
        await expect(runImageGeneration({ signal: controller.signal, fetchImpl })).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchImpl).not.toHaveBeenCalled();
    });
    test('cancellation during queue acknowledgement uses the returned immutable job and revision', async () => {
        const controller = new AbortController();
        const fetchImpl = jest.fn()
            .mockImplementationOnce(async () => { controller.abort(); return reply({ jobId: 'original-job' }); })
            .mockResolvedValueOnce(reply({ id: 'original-job', status: 'running', revision: 2 }))
            .mockResolvedValueOnce(reply({ aborted: true }));
        await expect(runImageGeneration({ prompt: 'Portrait', signal: controller.signal, fetchImpl }))
            .rejects.toMatchObject({ name: 'AbortError' });
        expect(fetchImpl.mock.calls[2][0]).toBe('/api/multihog/images/jobs/original-job/abort');
        expect(JSON.parse(fetchImpl.mock.calls[2][1].body).expectedRevision).toBe(2);
    });
    test('failed jobs retain the structured job ID for explicit review', async () => {
        const fetchImpl = jest.fn().mockResolvedValueOnce(reply({ jobId: 'job' }))
            .mockResolvedValueOnce(reply({ id: 'job', status: 'failed', revision: 9,
                error: { code: 'IMAGE_TARGET_CONFLICT', message: 'Changed target' }, output: { reference: 'retained' } }));
        await expect(runImageGeneration({ prompt: 'Portrait', fetchImpl }))
            .rejects.toMatchObject({ code: 'IMAGE_TARGET_CONFLICT', jobId: 'job', job: { output: { reference: 'retained' } } });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
    test('cancellation re-reads a changed job revision instead of forcing a stale abort', async () => {
        const controller = new AbortController();
        const fetchImpl = jest.fn()
            .mockImplementationOnce(async () => { controller.abort(); return reply({ jobId: 'job' }); })
            .mockResolvedValueOnce(reply({ id: 'job', status: 'running', revision: 2 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'REVISION_CONFLICT', error: 'Changed' }), { status: 409 }))
            .mockResolvedValueOnce(reply({ id: 'job', status: 'waiting_retry', revision: 3 }))
            .mockResolvedValueOnce(reply({ aborted: true }));
        await expect(runImageGeneration({ prompt: 'Portrait', signal: controller.signal, fetchImpl }))
            .rejects.toMatchObject({ name: 'AbortError' });
        expect(JSON.parse(fetchImpl.mock.calls[4][1].body).expectedRevision).toBe(3);
    });
    test('a lost subscriber does not cancel a durable job', async () => {
        const fetchImpl = jest.fn().mockResolvedValueOnce(reply({ jobId: 'job' }))
            .mockRejectedValueOnce(new Error('Network lost'));
        await expect(runImageGeneration({ prompt: 'Portrait', fetchImpl })).rejects.toThrow('Network lost');
        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(fetchImpl.mock.calls.every(([url]) => !url.endsWith('/abort'))).toBe(true);
    });
    test('retry and list do not infer a target from browser globals', async () => {
        const fetchImpl = jest.fn(async () => reply({ jobs: [] }));
        await listImageJobs('original', { fetchImpl });
        await controlImageJob({ id: 'job', revision: 9 }, 'retry', { mutationId: 'retry', fetchImpl });
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ chatId: 'original' });
        expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toEqual({ expectedRevision: 9, mutationId: 'retry' });
    });
    test('native location previews flush native settings and send the image type without an apply target', async () => {
        const events = [];
        const flushNative = jest.fn(async () => { events.push('flush'); return 4; });
        const fetchImpl = jest.fn()
            .mockImplementationOnce(async () => { events.push('start'); return reply({ jobId: 'native-job', revision: 1 }); })
            .mockResolvedValueOnce(reply({ id: 'native-job', revision: 2, status: 'succeeded', output: { reference: '/api/multihog/images/media/native' } }));
        const result = await runImageGeneration({
            prompt: 'Castle at dusk', source: 'native', model: '',
            chatId: 'original', expectedChatRevision: 8, imageType: 'location',
            mutationId: 'queue-native', fetchImpl, flushNative,
        });
        expect(events).toEqual(['flush', 'start']);
        expect(flushNative).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({ source: 'native', prompt: 'Castle at dusk', imageType: 'location', target: null });
        expect(result.output.reference).toBe('/api/multihog/images/media/native');
    });
    test('triggerCurrentSceneArt flushes native settings before requesting scene generation', async () => {
        const events = [];
        const flushNative = jest.fn(async () => { events.push('flush'); return 5; });
        const fetchImpl = jest.fn(async () => { events.push('trigger'); return reply({ queued: true, jobId: 'scene-1' }); });
        const res = await triggerCurrentSceneArt({
            chatId: 'original', expectedChatRevision: 8, source: 'native', mutationId: 'scene-trig', fetchImpl, flushNative,
        });
        expect(events).toEqual(['flush', 'trigger']);
        expect(fetchImpl.mock.calls[0][0]).toBe('/api/multihog/images/scene/trigger');
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ chatId: 'original', expectedChatRevision: 8, mutationId: 'scene-trig' });
        expect(res).toEqual({ queued: true, jobId: 'scene-1' });
    });
});
