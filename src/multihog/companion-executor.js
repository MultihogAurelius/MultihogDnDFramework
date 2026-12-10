import { MultihogStateError } from './errors.js';
import { collectUtilityOutput } from './utility-model-output.js';
import { redactSecrets } from './provider-dispatch.js';
import { companionActionArgs, normalizeCompanionAction, parseCompanionFallbackActions,
    formatCompanionActionReceipt } from '../../public/scripts/multihog/companion-contract.js';

const labels = { command_state_tracker: 'State Tracker', command_lorebook_agent: 'Lorebook Agent', command_map_updater: 'Map Updater', act_for_user: 'Player turn' };
const unavailable = new Set(['COMPANION_PROFILE_REQUIRED', 'COMPANION_CHOICE_CONFLICT', 'MAP_SITE_REQUIRED', 'MAP_SITE_AMBIGUOUS', 'MAP_SCOPE_CONFLICT']);
const invalid = message => new MultihogStateError(message, 'INVALID_COMPANION_OUTPUT', 422);

function validateAction(action) {
    if (!action || !labels[action.name] || (action.instruction && Buffer.byteLength(action.instruction) > 32 * 1024)
        || (action.action_text && Buffer.byteLength(action.action_text) > 32 * 1024)
        || (action.commentary && Buffer.byteLength(action.commentary) > 32 * 1024)) throw invalid('Companion requested an invalid or oversized command.');
}

/** One durable step, never a browser-owned tool loop or an HTTP request to ourselves. */
export async function executeCompanionStep({ repository, chats, run, provider, request, secrets }) {
    const progress = run.output || { phase: 'model', turn: 0, actionCount: 0, results: [] };
    const conversation = progress.conversation || [];
    const advance = (next, observations = null, delay = 0) => repository.advanceCompanionRun({ runId: run.id,
        leaseToken: run.leaseToken, progress: observations ? { ...next, conversation: observations } : next, delay });
    const finish = content => repository.completeCompanionRun({ runId: run.id, leaseToken: run.leaseToken, content, progress });
    function consume(result) {
        const next = { ...progress, results: [...progress.results, result], actionCount: progress.actionCount + 1,
            actionIndex: progress.actionIndex + 1, phase: 'actions', childRunId: null };
        if (next.actionIndex < next.actions.length) return advance(next);
        const observation = progress.nativeToolId ? { role: 'tool', tool_call_id: progress.nativeToolId, content: JSON.stringify(result) }
            : { role: 'user', content: `[FIRST-PARTY ACTION RESULTS — authoritative; already executed; do not repeat]\n${JSON.stringify(next.results.slice(progress.batchResultOffset))}\nSummarize completed work accurately without repeating it.` };
        if (next.turn >= 6 || next.actionCount >= 4) {
            return repository.completeCompanionRun({ runId: run.id, leaseToken: run.leaseToken,
                content: formatCompanionActionReceipt(next.results), progress: next });
        }
        return advance({ ...next, phase: 'model', actions: [], nativeToolId: null }, [...conversation, observation]);
    }
    if (progress.phase === 'waiting') {
        const child = repository.getGenerationRun(progress.childRunId);
        if (['barrier_failed', 'failed', 'aborted'].includes(child.status)) {
            throw new MultihogStateError('A required Companion command failed. Retry the request to resume its failed work.', 'COMPANION_CHILD_FAILED', 409, { runId: child.id });
        }
        if (child.status !== 'finalized') return advance(progress, null, 500);
        const outputs = child.jobs.filter(job => job.required).map(job => job.output || {});
        const skipped = outputs.some(output => output.skipped);
        const noop = outputs.length && outputs.every(output => output.noop);
        return consume({ action: labels[progress.actions[progress.actionIndex].name], success: !skipped,
            status: skipped ? 'unavailable' : noop ? 'noop' : 'completed', childRunId: child.id,
            message: skipped ? 'The agent reported this command unavailable.' : noop ? 'No change was needed.' : 'The command committed successfully.' });
    }
    if (progress.phase === 'actions') {
        const action = progress.actions[progress.actionIndex];
        validateAction(action);
        if (run.policy.allowedActions?.[action.name] === false) {
            return consume({ action: labels[action.name], success: false, status: 'unavailable',
                message: run.policy.temporary ? 'This action requires an active chat.' : 'This component is disabled or paused.' });
        }
        try { return action.name === 'act_for_user' ? chats.queueCompanionPlayerTurn({ runId: run.id, leaseToken: run.leaseToken })
            : chats.queueCompanionCommand({ runId: run.id, leaseToken: run.leaseToken }); }
        catch (error) {
            if (!unavailable.has(error.code)) throw error;
            return consume({ action: labels[action.name], success: false, status: 'unavailable', message: error.message });
        }
    }
    if (progress.phase !== 'model') throw invalid('The durable Companion phase is invalid.');
    if (progress.turn >= 6) return finish(progress.results.length ? formatCompanionActionReceipt(progress.results) : 'I could not complete that request.');
    let output;
    try { output = redactSecrets(await collectUtilityOutput(provider, { ...request, messages: [...run.messages, ...conversation] }), secrets); }
    catch (error) {
        if (progress.results.length && !request.signal?.aborted && error.name !== 'AbortError') {
            return finish(formatCompanionActionReceipt(progress.results, { summaryFailed: true }));
        }
        throw error;
    }
    let native = null;
    if (output.toolCall) {
        let args;
        try { args = JSON.parse(output.toolCall.rawArguments); } catch { throw invalid('Companion tool arguments are not valid JSON.'); }
        native = normalizeCompanionAction(output.toolCall.name, args);
        if (!native) throw invalid('Companion tool arguments do not describe a supported action.');
    }
    const fallback = native ? { actions: [], visibleText: output.content.trim() } : parseCompanionFallbackActions(output.content);
    const actions = native ? [native] : fallback.actions;
    actions.forEach(validateAction);
    if (!actions.length) return finish(fallback.visibleText || '(No response from the model.)');
    if (progress.actionCount + actions.length > 4) return finish(`${progress.results.length ? `${formatCompanionActionReceipt(progress.results)}\n\n` : ''}I stopped before running more commands because this request exceeded the Companion action limit. Please split it into smaller requests.`);
    const assistant = native ? { role: 'assistant', content: output.content || null, tool_calls: [{ id: output.toolCall.id,
        type: 'function', function: { name: native.name, arguments: JSON.stringify(companionActionArgs(native)) } }] }
        : { role: 'assistant', content: output.content };
    return advance({ ...progress, phase: 'actions', turn: progress.turn + 1, actions, actionIndex: 0,
        modelText: fallback.visibleText, nativeToolId: native ? output.toolCall.id : null, batchResultOffset: progress.results.length }, [...conversation, assistant]);
}
