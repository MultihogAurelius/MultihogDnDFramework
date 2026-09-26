import { createCreateAreaMapTool } from './map-architect-executor.js';
import { MultihogStateError } from './errors.js';
import { executeNarratorJob, NARRATOR_LEASE_MS } from './narrator-executor.js';
import { DETERMINISTIC_POST_TURN_KINDS, executePostTurnJob } from './post-turn-executor.js';
import { executeMapUpdaterJob, MAP_UPDATER_LEASE_MS } from './map-updater-executor.js';
import { executeMapEvolutionJob, MAP_EVOLUTION_LEASE_MS } from './map-evolution-executor.js';
import { executeLorebookAgentJob, LOREBOOK_AGENT_LEASE_MS } from './lorebook-agent-executor.js';
import { redactSecrets, resolveGenerationSecrets } from './provider-dispatch.js';
import { executeStateTrackerJob, STATE_TRACKER_LEASE_MS } from './state-tracker-executor.js';
import { executeUtilityGeneration, UTILITY_GENERATION_LEASE_MS } from './utility-generation-executor.js';
import {
    executeWorldProgressionJob,
    WORLD_PROGRESSION_JOB_KINDS,
    WORLD_PROGRESSION_LEASE_MS,
} from './world-progression-executor.js';

const CONTEXT_JOB_KINDS = Object.freeze(['pre-prompt-context', 'prompt-snapshot']);
const NARRATOR_JOB_KIND = 'narrator';
const STATE_TRACKER_JOB_KIND = 'state-tracker';
const MAP_UPDATER_JOB_KIND = 'map-updater';
const MAP_EVOLUTION_JOB_KIND = 'map-evolution';
const LOREBOOK_AGENT_JOB_KIND = 'lorebook-agent';

/**
 * Executes the complete first-party generation graph. Each modeled pass either
 * commits its result or records an explicit cadence/feature no-op.
 */
export class GenerationCoordinator {
    constructor(repository, options = {}) {
        this.repository = repository;
        this.chats = options.chats || null;
        this.lore = options.lore || null;
        this.provider = options.provider || null;
        this.directories = options.directories || null;
        this.tools = { CreateAreaMap: createCreateAreaMapTool(), ...options.tools };
        this.readSecret = options.readSecret;
        this.testHooks = options.testHooks || {};
        this.pollIntervalMs = Math.max(25, Number(options.pollIntervalMs) || 100);
        this.timer = null;
        this.running = false;
        this.inFlight = new Map();
    }

    get canExecuteNarrator() {
        return Boolean(this.provider && this.chats && this.directories);
    }

    #safeJobErrorMessage(error, job) {
        if (!(error instanceof MultihogStateError)) {
            return 'Generation failed unexpectedly; details withheld to protect credentials.';
        }
        try {
            const run = this.repository.getGenerationRun(job.runId);
            const secrets = resolveGenerationSecrets(this.directories, run.profile?.secretRefs, {
                readSecret: this.readSecret,
            });
            return redactSecrets(String(error?.message || error), secrets);
        } catch {
            return 'Generation failed; error details were withheld because credentials could not be redacted safely.';
        }
    }

    #safeJobError(error, job, fallbackCode) {
        const code = error instanceof MultihogStateError && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
            ? error.code : fallbackCode;
        return { code, message: this.#safeJobErrorMessage(error, job) };
    }

    runOnce({ limit = 25 } = {}) {
        let completed = 0;
        while (completed < limit) {
            const job = this.repository.claimNextJob({ kinds: CONTEXT_JOB_KINDS });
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
                    error: this.#safeJobError(error, job, 'GENERATION_CONTEXT_FAILED'),
                });
            }
            completed++;
        }
        while (completed < limit) {
            const job = this.repository.claimNextJob({ kinds: DETERMINISTIC_POST_TURN_KINDS });
            if (!job) break;
            try {
                const output = executePostTurnJob({
                    repository: this.repository,
                    chats: this.chats,
                    lore: this.lore,
                    job,
                });
                this.repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output });
            } catch (error) {
                this.repository.completeJob({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    error: this.#safeJobError(error, job, 'POST_TURN_FAILED'),
                });
            }
            completed++;
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({ kinds: [NARRATOR_JOB_KIND], leaseMs: NARRATOR_LEASE_MS });
            if (job) {
                const execution = this.#runNarrator(job);
                this.inFlight.set(job.id, execution);
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [STATE_TRACKER_JOB_KIND], leaseMs: STATE_TRACKER_LEASE_MS,
            });
            if (job) {
                const execution = this.#runStateTracker(job);
                this.inFlight.set(job.id, execution);
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [MAP_UPDATER_JOB_KIND], leaseMs: MAP_UPDATER_LEASE_MS,
            });
            if (job) {
                const execution = this.#runMapUpdater(job);
                this.inFlight.set(job.id, execution);
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: WORLD_PROGRESSION_JOB_KINDS, leaseMs: WORLD_PROGRESSION_LEASE_MS,
            });
            if (job) {
                const execution = this.#runWorldProgression(job);
                this.inFlight.set(job.id, execution);
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [MAP_EVOLUTION_JOB_KIND], leaseMs: MAP_EVOLUTION_LEASE_MS,
            });
            if (job) {
                const execution = this.#runMapEvolution(job);
                this.inFlight.set(job.id, execution);
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [LOREBOOK_AGENT_JOB_KIND], leaseMs: LOREBOOK_AGENT_LEASE_MS,
            });
            if (job) {
                const execution = this.#runLorebookAgent(job);
                this.inFlight.set(job.id, execution);
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const run = this.repository.claimNextUtilityRun({ leaseMs: UTILITY_GENERATION_LEASE_MS });
            if (run) {
                const controller = new AbortController();
                const execution = this.#runUtility(run, controller);
                this.inFlight.set(run.id, { execution, controller, type: 'utility' });
                completed++;
            }
        }
        return completed;
    }

    async waitForIdle() {
        while (true) {
            const started = this.runOnce();
            if (this.inFlight.size) {
                await Promise.allSettled([...this.inFlight.values()].map(value => value?.execution || value));
            } else if (!started) {
                break;
            }
        }
    }

    async #runNarrator(job) {
        try {
            await executeNarratorJob({
                repository: this.repository,
                chats: this.chats,
                lore: this.lore,
                job,
                provider: this.provider,
                directories: this.directories,
                tools: this.tools,
                testHooks: this.testHooks,
                readSecret: this.readSecret,
            });
        } catch (error) {
            try {
                this.repository.completeJob({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    error: this.#safeJobError(error, job, 'NARRATOR_EXECUTION_FAILED'),
                });
            } catch (completeError) {
                if (completeError.code !== 'GENERATION_JOB_LEASE_CONFLICT') {
                    console.error('[Multihog] Failed to record Narrator job error.', completeError);
                }
            }
        } finally {
            this.inFlight.delete(job.id);
        }
    }

    async #runStateTracker(job) {
        try {
            await executeStateTrackerJob({
                repository: this.repository,
                chats: this.chats,
                lore: this.lore,
                job,
                provider: this.provider,
                directories: this.directories,
                readSecret: this.readSecret,
            });
        } catch (error) {
            try {
                this.repository.completeJob({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    error: this.#safeJobError(error, job, 'STATE_TRACKER_EXECUTION_FAILED'),
                });
            } catch (completeError) {
                if (completeError.code !== 'GENERATION_JOB_LEASE_CONFLICT') {
                    console.error('[Multihog] Failed to record State Tracker job error.', completeError);
                }
            }
        } finally {
            this.inFlight.delete(job.id);
        }
    }

    async #runMapUpdater(job) {
        try {
            await executeMapUpdaterJob({
                repository: this.repository,
                chats: this.chats,
                lore: this.lore,
                job,
                provider: this.provider,
                directories: this.directories,
                readSecret: this.readSecret,
            });
        } catch (error) {
            try {
                this.repository.completeJob({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    error: this.#safeJobError(error, job, 'MAP_UPDATER_EXECUTION_FAILED'),
                });
            } catch (completeError) {
                if (completeError.code !== 'GENERATION_JOB_LEASE_CONFLICT') {
                    console.error('[Multihog] Failed to record Map Updater job error.', completeError);
                }
            }
        } finally {
            this.inFlight.delete(job.id);
        }
    }

    async #runWorldProgression(job) {
        await this.#runModeledAgent(job, executeWorldProgressionJob,
            'World Progression', 'WORLD_PROGRESSION_EXECUTION_FAILED');
    }

    async #runMapEvolution(job) {
        await this.#runModeledAgent(job, executeMapEvolutionJob,
            'Map Evolution', 'MAP_EVOLUTION_EXECUTION_FAILED');
    }

    async #runLorebookAgent(job) {
        await this.#runModeledAgent(job, executeLorebookAgentJob,
            'Lorebook Agent', 'LOREBOOK_AGENT_EXECUTION_FAILED');
    }

    async #runModeledAgent(job, execute, label, fallbackCode) {
        try {
            await execute({
                repository: this.repository,
                chats: this.chats,
                lore: this.lore,
                job,
                provider: this.provider,
                directories: this.directories,
                readSecret: this.readSecret,
            });
        } catch (error) {
            try {
                this.repository.completeJob({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    error: this.#safeJobError(error, job, fallbackCode),
                });
            } catch (completeError) {
                if (completeError.code !== 'GENERATION_JOB_LEASE_CONFLICT') {
                    console.error(`[Multihog] Failed to record ${label} job error.`, completeError);
                }
            }
        } finally {
            this.inFlight.delete(job.id);
        }
    }

    async #runUtility(run, controller) {
        try {
            await executeUtilityGeneration({
                repository: this.repository,
                run,
                provider: this.provider,
                directories: this.directories,
                readSecret: this.readSecret,
                signal: controller.signal,
            });
        } catch (error) {
            if (error.code !== 'UTILITY_LEASE_CONFLICT') {
                console.error('[Multihog] Utility generation failed outside its durable job boundary.', error);
            }
        } finally {
            this.inFlight.delete(run.id);
        }
    }

    abortUtility(runId, mutationId) {
        const result = this.repository.abortUtilityRun({ runId, mutationId });
        this.inFlight.get(String(runId || ''))?.controller?.abort();
        return result;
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
        for (const value of this.inFlight.values()) value?.controller?.abort?.();
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }
}

export {
    CONTEXT_JOB_KINDS as SUPPORTED_JOB_KINDS,
    NARRATOR_JOB_KIND,
    STATE_TRACKER_JOB_KIND,
    MAP_UPDATER_JOB_KIND,
    MAP_EVOLUTION_JOB_KIND,
    LOREBOOK_AGENT_JOB_KIND,
};
