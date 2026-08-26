export class AppStateError extends Error {
    constructor(message, code = 'APP_STATE_ERROR', status = 500, details = undefined) {
        super(message);
        this.name = this.constructor.name;
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

export class RevisionConflictError extends AppStateError {
    constructor(expectedRevision, actualRevision) {
        super('The document changed after it was loaded.', 'REVISION_CONFLICT', 409, { expectedRevision, actualRevision });
    }
}

export class MutationReuseError extends AppStateError {
    constructor() {
        super('A mutation ID was reused with different content.', 'MUTATION_ID_REUSE', 409);
    }
}

export class WriterLeaseError extends AppStateError {
    constructor(message = 'This browser tab does not hold the writer lease.') {
        super(message, 'WRITER_LEASE_REQUIRED', 423);
    }
}

export class MigrationError extends AppStateError {
    constructor(message, details = undefined) {
        super(message, 'MIGRATION_FAILED', 503, details);
    }
}
