export class LorebookError extends Error {
    constructor(message, code = 'LOREBOOK_ERROR', status = 500, details = undefined) {
        super(message);
        this.name = this.constructor.name;
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

export class LorebookRevisionConflictError extends LorebookError {
    constructor(expectedRevision, actualRevision) {
        super('The lorebook changed after it was loaded.', 'REVISION_CONFLICT', 409, {
            expectedRevision,
            actualRevision,
        });
    }
}

export class LorebookMutationReuseError extends LorebookError {
    constructor() {
        super('A lorebook mutation ID was reused with different content.', 'MUTATION_ID_REUSE', 409);
    }
}

export class LorebookNotFoundError extends LorebookError {
    constructor(identifier) {
        super(`Lorebook entry not found: ${identifier}`, 'ENTRY_NOT_FOUND', 404, { identifier });
    }
}

export class LorebookProjectionError extends LorebookError {
    constructor(message, details = undefined) {
        super(message, 'PROJECTION_UNAVAILABLE', 503, details);
    }
}
