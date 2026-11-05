import { commitGenerationMutation } from './generation-transaction.js';
import { MultihogStateError } from './errors.js';
import { sanitizeProviderFootprint, sanitizeReportedUsage } from './provider-accounting.js';

export const MAX_PROVIDER_ACCOUNTING_ROWS = 4096;
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const invalid = message => new MultihogStateError(message, 'PROVIDER_ACCOUNTING_INVALID', 400);

/** Two small journaled mutations per actual request; never a prompt/history payload. */
export function recordProviderAccounting(repository, context, event) {
    if (!uuid(event?.requestId) || !['start', 'finish'].includes(event.phase) || !['generation', 'utility'].includes(context?.kind)) throw invalid('Invalid provider accounting identity.');
    const footprint = event.phase === 'start' ? sanitizeProviderFootprint(event.footprint) : null;
    if (event.phase === 'start' && !footprint) throw invalid('Invalid provider request footprint.');
    const usage = sanitizeReportedUsage(event.usage);
    const status = event.phase === 'start' ? 'pending' : event.outcome;
    if (event.phase === 'finish' && !['completed', 'failed', 'cancelled'].includes(status)) throw invalid('Invalid provider accounting outcome.');
    const usageStatus = event.phase === 'start' ? 'pending' : usage ? 'reported'
        : event.usageStatus === 'invalid' || event.usage != null ? 'invalid' : 'missing';
    const runId = String(context.runId || ''), jobId = context.kind === 'generation' ? String(context.jobId || '') : null;
    const request = { action: 'provider.accounting', kind: context.kind, runId, jobId,
        requestId: event.requestId, phase: event.phase, footprint, status, usage, usageStatus };
    return commitGenerationMutation(repository, { mutationId: `provider-accounting:${event.requestId}:${event.phase}`, request, apply() {
        const db = repository.database, now = Date.now();
        if (event.phase === 'start') {
            const owner = context.kind === 'generation'
                ? db.prepare('SELECT run_id, status, lease_token, lease_expires_at FROM multihog_generation_jobs WHERE id=?').get(jobId)
                : db.prepare('SELECT id AS run_id, status, lease_token, lease_expires_at FROM multihog_utility_runs WHERE id=?').get(runId);
            if (!owner || owner.run_id !== runId || owner.status !== 'running' || !context.leaseToken
                || owner.lease_token !== context.leaseToken || Number(owner.lease_expires_at) <= now) {
                throw new MultihogStateError('Provider request no longer owns its execution lease.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
            }
            db.prepare(`INSERT INTO multihog_provider_accounting VALUES (?, ?, ?, ?, ?, NULL, 'pending', 'pending', ?, ?)`)
                .run(event.requestId, context.kind === 'generation' ? runId : null, context.kind === 'utility' ? runId : null,
                    jobId, JSON.stringify(footprint), now, now);
            db.prepare(`DELETE FROM multihog_provider_accounting WHERE id IN
                (SELECT id FROM multihog_provider_accounting ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`)
                .run(MAX_PROVIDER_ACCOUNTING_ROWS);
        } else {
            const row = db.prepare('SELECT run_id, utility_run_id, job_id FROM multihog_provider_accounting WHERE id=?').get(event.requestId);
            if (!row) return { retained: false }; // Bounded telemetry may already have been pruned/cascaded.
            if ((context.kind === 'generation' ? row.run_id : row.utility_run_id) !== runId || row.job_id !== jobId) throw invalid('Provider accounting target changed.');
            db.prepare('UPDATE multihog_provider_accounting SET usage_json=?, status=?, usage_status=?, updated_at=? WHERE id=?')
                .run(usage ? JSON.stringify(usage) : null, status, usageStatus, now, event.requestId);
        }
        return { retained: true, requestId: event.requestId, status, usageStatus };
    } });
}

export function readProviderAccounting(database, kind, runId) {
    const column = kind === 'utility' ? 'utility_run_id' : 'run_id';
    return database.prepare(`SELECT * FROM multihog_provider_accounting WHERE ${column}=? ORDER BY created_at, rowid`).all(runId)
        .map(row => {
            const footprint = sanitizeProviderFootprint(JSON.parse(row.footprint_json));
            const usage = row.usage_json ? sanitizeReportedUsage(JSON.parse(row.usage_json)) : null;
            return { requestId: row.id, jobId: row.job_id, status: row.status, footprint, usage,
                usageStatus: row.usage_status === 'reported' && !usage ? 'invalid' : row.usage_status };
        });
}

/** Close open measurements when their worker lease expires. A late trailer may still supply usage. */
export function cancelExpiredProviderAccounting(database, { jobId = null, utilityRunId = null, now }) {
    database.prepare(`UPDATE multihog_provider_accounting
        SET status = 'cancelled', usage_status = 'missing', updated_at = ?
        WHERE status = 'pending' AND (job_id = ? OR utility_run_id = ?)`)
        .run(now, jobId, utilityRunId);
}
