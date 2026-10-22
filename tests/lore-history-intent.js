import crypto from 'node:crypto';

/** Test callers exercise the same inspected revision and retry contract as HTTP. */
export function changeLoreHistory(repository, action, scopeId) {
    return repository.commitHistory({ scopeId, action, expectedRevision: repository.inspectHistory(scopeId).revision,
        mutationId: crypto.randomUUID() });
}
