import { describe, expect, jest, test } from '@jest/globals';
import { controlImageJob, listImageJobs, runImageGeneration } from '../public/scripts/multihog/image-generation-client.js';

const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
describe('first-party image job client', () => {
    test('sends only its captured target and returns a managed reference', async () => {
        const fetchImpl = jest.fn()
            .mockResolvedValueOnce(reply({ jobId: 'job', revision: 1 }))
            .mockResolvedValueOnce(reply({ id: 'job', revision: 2, status: 'succeeded', output: { reference: '/api/multihog/images/media/hash' } }));
        const result = await runImageGeneration({ prompt: 'Portrait', chatId: 'original', expectedChatRevision: 8,
            expectedVisualRevision: 2, target: { field: 'customPortraits', key: 'Sera' }, mutationId: 'queue', fetchImpl });
        expect(result.output.reference).toBe('/api/multihog/images/media/hash');
        expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({ chatId: 'original', expectedChatRevision: 8,
            expectedVisualRevision: 2, target: { field: 'customPortraits', key: 'Sera' }, mutationId: 'queue' });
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
});
