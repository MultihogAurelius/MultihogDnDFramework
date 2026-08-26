import { RevisionedSaveQueue } from '../public/scripts/revisioned-save-queue.js';

describe('RevisionedSaveQueue', () => {
    test('never overlaps writes and commits the newest snapshot after an in-flight change', async () => {
        let releaseFirst;
        let active = 0;
        let maximumActive = 0;
        const commits = [];
        const queue = new RevisionedSaveQueue({
            initialRevision: 4,
            commit: async request => {
                active++;
                maximumActive = Math.max(maximumActive, active);
                commits.push(request);
                if (commits.length === 1) await new Promise(resolve => { releaseFirst = resolve; });
                active--;
                return { revision: request.expectedRevision + 1 };
            },
        });

        const first = queue.enqueue({ value: 'old' });
        await Promise.resolve();
        queue.enqueue({ value: 'newest' });
        releaseFirst();
        await first;

        expect(maximumActive).toBe(1);
        expect(commits).toHaveLength(2);
        expect(commits[0]).toMatchObject({ snapshot: { value: 'old' }, expectedRevision: 4 });
        expect(commits[1]).toMatchObject({ snapshot: { value: 'newest' }, expectedRevision: 5 });
        expect(queue.revision).toBe(6);
    });

    test('does not advance the revision or report success after a failed commit', async () => {
        const queue = new RevisionedSaveQueue({
            initialRevision: 2,
            commit: async () => { throw new Error('network down'); },
        });
        await expect(queue.enqueue({ value: 'unsaved' })).rejects.toThrow('network down');
        expect(queue.revision).toBe(2);
        expect(queue.pending).toBe(true);
    });

    test('rejects an invalid or out-of-sequence acknowledgement', async () => {
        const queue = new RevisionedSaveQueue({ initialRevision: 7, commit: async () => ({ revision: 9 }) });
        await expect(queue.enqueue({})).rejects.toThrow('invalid document revision');
        expect(queue.revision).toBe(7);
    });

    test('snapshots the JSON document without transient browser callbacks', async () => {
        let committed;
        const queue = new RevisionedSaveQueue({
            initialRevision: 0,
            commit: async request => {
                committed = request.snapshot;
                return { revision: 1 };
            },
        });

        await queue.enqueue({ durable: { value: 42 }, transient: () => 'runtime only' });

        expect(committed).toEqual({ durable: { value: 42 } });
    });
});
