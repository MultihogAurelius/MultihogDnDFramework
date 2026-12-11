/**
 * Serializes optimistic document writes and coalesces changes made while a
 * request is in flight. There is never more than one commit callback running.
 */
import { generateUuid } from './multihog/uuid.js';

export class RevisionedSaveQueue {
    #revision;
    #commit;
    #onCommitted;
    #dirtyGeneration = 0;
    #committedGeneration = 0;
    #latestSnapshot = null;
    #drainPromise = null;

    constructor({ initialRevision, commit, onCommitted = async () => {} }) {
        if (!Number.isInteger(initialRevision) || initialRevision < 0) throw new TypeError('initialRevision must be non-negative.');
        this.#revision = initialRevision;
        this.#commit = commit;
        this.#onCommitted = onCommitted;
    }

    get revision() { return this.#revision; }
    get pending() { return this.#committedGeneration < this.#dirtyGeneration; }

    enqueue(snapshot) {
        // Settings are JSON documents. Taking the immutable snapshot through
        // JSON serialization deliberately strips transient browser objects,
        // proxies, and callbacks that some integrations attach at runtime.
        this.#latestSnapshot = cloneJsonDocument(snapshot);
        this.#dirtyGeneration++;
        if (!this.#drainPromise) {
            this.#drainPromise = this.#drain().finally(() => { this.#drainPromise = null; });
        }
        return this.#drainPromise;
    }

    async flush() {
        while (this.#drainPromise) await this.#drainPromise;
        if (this.pending) throw Object.assign(new Error('The document still has unacknowledged changes. Reload before continuing.'),
            { code: 'DOCUMENT_UNACKNOWLEDGED' });
    }

    async #drain() {
        while (this.#committedGeneration < this.#dirtyGeneration) {
            const generation = this.#dirtyGeneration;
            const snapshot = cloneJsonDocument(this.#latestSnapshot);
            const acknowledgement = await this.#commit({
                snapshot,
                expectedRevision: this.#revision,
                mutationId: generateUuid(),
            });
            const revision = Number(acknowledgement?.revision);
            if (!Number.isInteger(revision) || revision !== this.#revision + 1) {
                throw new Error('The server returned an invalid document revision.');
            }
            this.#revision = revision;
            this.#committedGeneration = generation;
            await this.#onCommitted(snapshot, acknowledgement);
        }
    }
}

function cloneJsonDocument(value) {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new TypeError('A revisioned document must be JSON-serializable.');
    return JSON.parse(serialized);
}
