const contributions = new Map();

/** Register a deterministic first-party prompt contribution. */
export function registerPromptContribution({ id, order = 0, compose }) {
    if (!id || typeof compose !== 'function') throw new TypeError('A prompt contribution ID and compose function are required.');
    contributions.set(id, { id, order: Number(order) || 0, compose });
    return () => contributions.delete(id);
}

/** Apply first-party prompt contributors in stable order. */
export async function composeFirstPartyPrompt(chat, contextSize, abort, type) {
    for (const contribution of [...contributions.values()]
        .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))) {
        await contribution.compose(chat, contextSize, abort, type);
    }
}

export function listPromptContributions() {
    return [...contributions.values()]
        .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id))
        .map(({ id, order }) => ({ id, order }));
}
