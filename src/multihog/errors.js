export class MultihogStateError extends Error {
    constructor(message, code = 'MULTIHOG_STATE_ERROR', status = 500, details) {
        super(message);
        this.name = 'MultihogStateError';
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

export class MultihogRevisionConflictError extends MultihogStateError {
    constructor(expectedRevision, actualRevision) {
        super('Multihog component revision conflict.', 'REVISION_CONFLICT', 409, {
            expectedRevision,
            actualRevision,
        });
    }
}

export class MultihogMutationReuseError extends MultihogStateError {
    constructor() {
        super('The mutation ID was already used with a different request.', 'MUTATION_ID_REUSED', 409);
    }
}
