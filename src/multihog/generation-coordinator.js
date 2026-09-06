const SUPPORTED_JOB_KINDS = Object.freeze(['pre-prompt-context', 'prompt-snapshot']);

/**
 * Executes only generation jobs for which the server has a real handler.
 * Unsupported jobs remain queued; they are never acknowledged as successful
 * by a placeholder implementation.
 */
export class GenerationCoordinator {
    constructor(repository, options = {}) {
        this.repository = repository;
        this.pollIntervalMs = Math.max(25, Number(options.pollIntervalMs) || 100);
        this.timer = null;
        this.running = false;
    }

    runOnce({ limit = 25 } = {}) {
        let completed = 0;
        while (completed < limit) {
            const job = this.repository.claimNextJob({ kinds: SUPPORTED_JOB_KINDS });
            if (!job) break;
            try {
                if (job.kind === 'pre-prompt-context') {
                    this.repository.completePrePromptContextJob({ jobId: job.id, leaseToken: job.leaseToken });
                } else {
                    this.repository.completePromptSnapshotJob({ jobId: job.id, leaseToken: job.leaseToken });
                }
            } catch (error) {
                this.repository.completeJob({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    error: { code: error.code || 'GENERATION_CONTEXT_FAILED', message: error.message },
                });
            }
            completed++;
        }
        return completed;
    }

    start() {
        if (this.running) return;
        this.running = true;
        const poll = () => {
            if (!this.running) return;
            try {
                this.runOnce();
            } catch (error) {
                console.error('[Multihog] Generation coordinator poll failed.', error);
            }
            if (!this.running) return;
            this.timer = setTimeout(poll, this.pollIntervalMs);
            this.timer.unref?.();
        };
        poll();
    }

    stop() {
        this.running = false;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }
}

export { SUPPORTED_JOB_KINDS };
