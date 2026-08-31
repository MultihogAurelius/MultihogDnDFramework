export class ChatStateError extends Error {
    constructor(message, code = 'CHAT_STATE_ERROR', status = 500, details = undefined) {
        super(message);
        this.name = this.constructor.name;
        this.code = code;
        this.status = status;
        this.details = details;
    }
}

export class ChatNotFoundError extends ChatStateError {
    constructor(chatId) {
        super('Chat not found.', 'CHAT_NOT_FOUND', 404, { chatId });
    }
}

export class ChatRevisionConflictError extends ChatStateError {
    constructor(expectedRevision, actualRevision) {
        super('The chat changed after it was loaded.', 'REVISION_CONFLICT', 409, {
            expectedRevision,
            actualRevision,
        });
    }
}

export class ChatMutationReuseError extends ChatStateError {
    constructor() {
        super('A mutation ID was reused with different content.', 'MUTATION_ID_REUSE', 409);
    }
}

export class ChatLoadTokenError extends ChatStateError {
    constructor() {
        super('A successful load of this exact chat revision is required before writing.', 'LOAD_TOKEN_REQUIRED', 428);
    }
}
