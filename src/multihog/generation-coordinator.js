import { createCreateAreaMapTool, executeManualArchitectJob } from './map-architect-executor.js';
import { chatReaderForRebuild, getJobGenerationRun } from './derived-rebuild.js';
import { MultihogStateError } from './errors.js';
import { executeNarratorJob, NARRATOR_LEASE_MS } from './narrator-executor.js';
import { DETERMINISTIC_POST_TURN_KINDS, executePostTurnJob } from './post-turn-executor.js';
import { executeMapUpdaterJob, MAP_UPDATER_LEASE_MS } from './map-updater-executor.js';
import { executeMapEvolutionJob, MAP_EVOLUTION_LEASE_MS } from './map-evolution-executor.js';
import { executeLorebookAgentJob, LOREBOOK_AGENT_LEASE_MS } from './lorebook-agent-executor.js';
import { redactSecrets, resolveGenerationSecrets } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';
import { color } from '../util.js';
import { executeStateTrackerJob, STATE_TRACKER_LEASE_MS } from './state-tracker-executor.js';
import { executeUtilityGeneration, UTILITY_GENERATION_LEASE_MS } from './utility-generation-executor.js';
import { executeImageJob } from './image-job-executor.js';
import {
    executeWorldProgressionJob,
    WORLD_PROGRESSION_JOB_KINDS,
    WORLD_PROGRESSION_LEASE_MS,
} from './world-progression-executor.js';

const CONTEXT_JOB_KINDS = Object.freeze(['pre-prompt-context', 'prompt-snapshot', 'derived-rebuild-context']);
const NARRATOR_JOB_KIND = 'narrator';
const STATE_TRACKER_JOB_KIND = 'state-tracker';
const MAP_UPDATER_JOB_KIND = 'map-updater';
const MAP_EVOLUTION_JOB_KIND = 'map-evolution';
const LOREBOOK_AGENT_JOB_KIND = 'lorebook-agent';
const JOB_HEARTBEAT_MS = 60_000;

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
        this.imageFetch = options.imageFetch;
        this.invokeNativeEndpoint = options.invokeNativeEndpoint;
        this.testHooks = options.testHooks || {};
        this.pollIntervalMs = Math.max(25, Number(options.pollIntervalMs) || 100);
        this.timer = null;
        this.running = false;
        this.stopped = false;
        this.inFlight = new Map();
        this.imageInFlight = new Map();
    }

    get canExecuteNarrator() {
        return Boolean(this.provider && this.chats && this.directories);
    }

    #safeJobErrorMessage(error, job) {
        if (!(error instanceof MultihogStateError)) {
            return 'Generation failed unexpectedly; details withheld to protect credentials.';
        }
        if (error.code === 'PROVIDER_SECRET_MISSING') {
            return 'The selected connection is missing a required API key. Check its saved credential in Connections.';
        }
        if (['PROVIDER_SECRET_UNAVAILABLE', 'PROVIDER_SECRET_READER_REQUIRED'].includes(error.code)) {
            return 'The server could not read the selected connection’s credentials.';
        }
        try {
            const run = this.repository.getGenerationRun(job.runId);
            const kind = job.kind === 'lorebook-cleanup' ? LOREBOOK_AGENT_JOB_KIND
                : job.kind === 'world-progression-recheck' ? 'world-progression' : job.kind;
            const profile = generationProfileFor(run, kind);
            const secrets = resolveGenerationSecrets(this.directories, profile.secretRefs, {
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
        const message = this.#safeJobErrorMessage(error, job);
        const { rule, path, rejectedId } = error?.details || {};
        const validation = code === 'LOREBOOK_AGENT_INVALID_ACTION'
            && ['commit_shape', 'unknown_entry_id'].includes(rule)
            && typeof path === 'string' && /^[a-zA-Z0-9_.\[\]]{1,96}$/.test(path)
            ? { rule, path, ...(rule === 'unknown_entry_id' && typeof rejectedId === 'string'
                && /^[A-Z][A-Z0-9_]{0,31}:[1-9]\d{0,15}$/.test(rejectedId)
                && message.includes(`unknown lore entry ID ${rejectedId}.`) ? { rejectedId } : {}) }
            : undefined;
        return { code, message, ...(validation ? { validation } : {}) };
    }

    runOnce({ limit = 25 } = {}) {
        if (this.stopped) return 0;
        let completed = 0;
        // One independent image lane: slow scene art cannot occupy a Narrator or agent slot.
        if (this.directories && this.readSecret && !this.imageInFlight.size) {
            const job = this.repository.images.claim();
            if (job) {
                const controller = new AbortController();
                const execution = this.#runImage(job, controller);
                this.imageInFlight.set(job.id, { execution, controller });
                completed++;
            }
        }
        while (completed < limit) {
            const job = this.repository.claimNextJob({ kinds: CONTEXT_JOB_KINDS });
            if (!job) break;
            try {
                if (job.kind === 'pre-prompt-context') {
                    this.repository.completePrePromptContextJob({ jobId: job.id, leaseToken: job.leaseToken });
                } else if (job.kind === 'derived-rebuild-context') {
                    this.repository.completeRebuildContextJob({ jobId: job.id, leaseToken: job.leaseToken });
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
                const completion = executePostTurnJob({
                    repository: this.repository,
                    chats: chatReaderForRebuild(this.chats, getJobGenerationRun(this.repository, job)),
                    lore: this.lore,
                    job,
                });
                this.repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, ...completion });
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
            const job = this.repository.claimNextJob({ kinds: ['map-architect'], leaseMs: NARRATOR_LEASE_MS });
            if (job) {
                this.#launchJob(job, executeManualArchitectJob, 'Map Architect', 'MAP_ARCHITECT_EXECUTION_FAILED');
                completed++;
            }
        }
        // A slow agent in another campaign must not occupy the Narrator slot.
        // The per-chat turn barrier still controls which Narrator jobs can be queued.
        if (completed < limit && this.canExecuteNarrator && ![...this.inFlight.values()].some(job => job.type === NARRATOR_JOB_KIND)) {
            const job = this.repository.claimNextJob({ kinds: [NARRATOR_JOB_KIND], leaseMs: NARRATOR_LEASE_MS });
            if (job) {
                this.#launchJob(job, executeNarratorJob, 'Narrator', 'NARRATOR_EXECUTION_FAILED');
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [STATE_TRACKER_JOB_KIND], leaseMs: STATE_TRACKER_LEASE_MS,
            });
            if (job) {
                this.#launchJob(job, executeStateTrackerJob, 'State Tracker', 'STATE_TRACKER_EXECUTION_FAILED');
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [MAP_UPDATER_JOB_KIND], leaseMs: MAP_UPDATER_LEASE_MS,
            });
            if (job) {
                this.#launchJob(job, executeMapUpdaterJob, 'Map Updater', 'MAP_UPDATER_EXECUTION_FAILED');
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: WORLD_PROGRESSION_JOB_KINDS, leaseMs: WORLD_PROGRESSION_LEASE_MS,
            });
            if (job) {
                this.#launchJob(job, executeWorldProgressionJob, 'World Progression', 'WORLD_PROGRESSION_EXECUTION_FAILED');
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [MAP_EVOLUTION_JOB_KIND], leaseMs: MAP_EVOLUTION_LEASE_MS,
            });
            if (job) {
                this.#launchJob(job, executeMapEvolutionJob, 'Map Evolution', 'MAP_EVOLUTION_EXECUTION_FAILED');
                completed++;
            }
        }
        if (completed < limit && this.canExecuteNarrator && !this.inFlight.size) {
            const job = this.repository.claimNextJob({
                kinds: [LOREBOOK_AGENT_JOB_KIND, 'lorebook-cleanup'], leaseMs: LOREBOOK_AGENT_LEASE_MS,
            });
            if (job) {
                this.#launchJob(job, executeLorebookAgentJob, 'Lorebook Agent', 'LOREBOOK_AGENT_EXECUTION_FAILED');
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
            if (this.inFlight.size || this.imageInFlight.size) {
                await Promise.allSettled([...this.inFlight.values(), ...this.imageInFlight.values()].map(value => value?.execution || value));
            } else if (!started) {
                break;
            }
        }
    }

    #launchJob(job, execute, label, fallbackCode) {
        const controller = new AbortController();
        const active = { controller, runId: job.runId, type: job.kind, job, readPendingDraft: null, execution: null };
        this.inFlight.set(job.id, active);
        active.execution = this.#runModeledAgent(job, execute, label, fallbackCode, controller, active);
    }

    async #runModeledAgent(job, execute, label, fallbackCode, controller, active) {
        const upstream = this.provider;
        const recordAccounting = event => this.repository.recordProviderAccounting({
            kind: 'generation', runId: job.runId, jobId: job.id, leaseToken: job.leaseToken,
        }, event);
        const signal = controller.signal;
        const renewLease = () => this.repository.renewJobLease({
            jobId: job.id, leaseToken: job.leaseToken, leaseMs: NARRATOR_LEASE_MS,
        });
        const heartbeat = setInterval(() => {
            if (signal.aborted) return;
            try { renewLease(); } catch {
                // Stop a writer that no longer owns its lease. The durable
                // expiry/retry path remains responsible for reclaiming work.
                controller.abort();
            }
        }, JOB_HEARTBEAT_MS);
        heartbeat.unref?.();
        // All nested model/tool requests inherit the owning job's cancellation.
        // Check after iteration as well: an aborted provider must not let a pass
        // commit a partial response even if it silently closes its iterator.
        const provider = { async *dispatch(request) {
            signal.throwIfAborted();
            renewLease();
            const requestSignal = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
            for await (const event of upstream.dispatch({ ...request, signal: requestSignal, onAccounting: recordAccounting })) {
                signal.throwIfAborted();
                yield event;
            }
            signal.throwIfAborted();
        } };
        try {
            await execute({
                repository: this.repository,
                chats: chatReaderForRebuild(this.chats, getJobGenerationRun(this.repository, job)),
                lore: this.lore,
                job,
                provider,
                directories: this.directories,
                readSecret: this.readSecret,
                tools: this.tools,
                testHooks: this.testHooks,
                registerPendingDraft: read => { active.readPendingDraft = read; },
                signal,
            });
        } catch (error) {
            // Cancellation is already durable (explicit abort), or represents
            // shutdown. Leave the lease for restart rather than recording a
            // failed attempt against a database that may have been closed.
            if (signal.aborted) return;
            try {
                const jobError = this.#safeJobError(error, job, fallbackCode);
                this.repository.completeJob({
                    jobId: job.id,
                    leaseToken: job.leaseToken,
                    error: jobError,
                });
                if (process.env.NODE_ENV !== 'test') {
                    console.warn(color.yellow(`[Multihog Generation] ${job.kind} failed (job ${job.id}, attempt ${job.attempts}) ${jobError.code}: ${JSON.stringify(jobError.message.slice(0, 2048))}`));
                }
            } catch (completeError) {
                if (completeError.code !== 'GENERATION_JOB_LEASE_CONFLICT') {
                    console.error(`[Multihog] Failed to record ${label} job error.`, completeError);
                }
            }
        } finally {
            clearInterval(heartbeat);
            this.inFlight.delete(job.id);
        }
    }

    async #runUtility(run, controller) {
        const signal = controller.signal;
        const renewLease = () => this.repository.renewUtilityLease({
            runId: run.id, leaseToken: run.leaseToken, leaseMs: UTILITY_GENERATION_LEASE_MS,
        });
        const heartbeat = setInterval(() => {
            if (signal.aborted) return;
            try { renewLease(); } catch { controller.abort(); }
        }, JOB_HEARTBEAT_MS);
        heartbeat.unref?.();
        const upstream = this.provider;
        const recordAccounting = event => this.repository.recordProviderAccounting({
            kind: 'utility', runId: run.id, leaseToken: run.leaseToken,
        }, event);
        const provider = { async *dispatch(request) {
            signal.throwIfAborted();
            renewLease();
            const requestSignal = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
            for await (const event of upstream.dispatch({ ...request, signal: requestSignal, onAccounting: recordAccounting })) {
                signal.throwIfAborted();
                yield event;
            }
            signal.throwIfAborted();
        } };
        try {
            await executeUtilityGeneration({
                repository: this.repository,
                chats: this.chats,
                run,
                provider,
                directories: this.directories,
                readSecret: this.readSecret,
                signal,
            });
        } catch (error) {
            if (!controller.signal.aborted && error.code !== 'UTILITY_LEASE_CONFLICT') {
                console.error('[Multihog] Utility generation failed outside its durable job boundary.', error);
            }
        } finally {
            clearInterval(heartbeat);
            this.inFlight.delete(run.id);
        }
    }

    async #runImage(job, controller) {
        const heartbeat = setInterval(() => {
            if (controller.signal.aborted) return;
            try { this.repository.images.renewLease({ jobId: job.id, leaseToken: job.leaseToken }); }
            catch { controller.abort(); }
        }, JOB_HEARTBEAT_MS);
        heartbeat.unref?.();
        try {
            await executeImageJob({ repository: this.repository, job, directories: this.directories,
                readSecret: this.readSecret, signal: controller.signal, fetchImpl: this.imageFetch,
                provider: this.provider, invokeNativeEndpoint: this.invokeNativeEndpoint });
        } catch {
            // A storage/redo failure leaves the lease reclaimable. Never emit an unsafe provider error.
            if (!controller.signal.aborted) console.error('[Multihog] Image job bookkeeping failed; its durable lease will be reclaimed.');
        } finally { clearInterval(heartbeat); this.imageInFlight.delete(job.id); }
    }

    abortImage(request) {
        const result = this.repository.images.control({ ...request, action: 'abort' });
        if (result.aborted) this.imageInFlight.get(request.jobId)?.controller.abort();
        return result;
    }

    abortUtility(runId, mutationId) {
        const result = this.repository.abortUtilityRun({ runId, mutationId });
        this.inFlight.get(String(runId || ''))?.controller?.abort();
        for (const jobId of result.childJobIds || []) this.inFlight.get(jobId)?.controller?.abort();
        return result;
    }

    #activeNarrator(runId) {
        return [...this.inFlight.values()].find(value => value.runId === runId && value.type === NARRATOR_JOB_KIND);
    }

    readNarratorPreview(runId) {
        const narrator = this.#activeNarrator(runId);
        return narrator?.controller.signal.aborted ? null : narrator?.readPendingDraft?.(true);
    }

    abortGeneration(runId, options) {
        const narrator = this.#activeNarrator(runId);
        const pending = narrator?.readPendingDraft?.();
        const result = this.repository.abortGeneration(runId, {
            ...options,
            pendingDraft: pending ? { ...pending, jobId: narrator.job.id, leaseToken: narrator.job.leaseToken } : null,
        });
        // Do not cancel anything until the repository accepts the abort. A
        // finalized Narrator's required post-turn work cannot be skipped here.
        for (const value of this.inFlight.values()) {
            if (value.runId === runId) value.controller.abort();
        }
        return result;
    }

    commitRuntimePower(input) {
        const result = this.repository.commitRuntimePower(input);
        // Durable cancellation is already committed. This only shortens provider teardown;
        // crash/restart and a missed notification remain protected by revoked leases.
        const cancelled = new Set(result.cancelledRunIds);
        for (const value of this.inFlight.values()) {
            if (cancelled.has(value.runId)) value.controller.abort();
        }
        return result;
    }

    start() {
        if (this.running) return;
        this.stopped = false;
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
        this.stopped = true;
        for (const value of this.inFlight.values()) value?.controller?.abort?.();
        for (const value of this.imageInFlight.values()) value.controller.abort();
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
