import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function stableJson(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

function hash(value) {
    return crypto.createHash('sha256').update(value).digest('hex');
}

export class UserStateRedoLog {
    constructor(userRoot, floorSequence = 0) {
        this.directory = path.join(userRoot, 'backups', 'user-state-recovery');
        this.filePath = path.join(this.directory, 'current.redo');
        this.coveragePath = `${this.filePath}.coverage.json`;
        fs.mkdirSync(this.directory, { recursive: true });
        this.frames = this.#readFrames();
        try { this.coveredThrough = Number(JSON.parse(fs.readFileSync(this.coveragePath, 'utf8')).sequence || 0); }
        catch { this.coveredThrough = 0; }
        this.pendingPrepared = new Map();
        for (const frame of this.frames) {
            if (frame.kind === 'PREPARED' && Number(frame.sequence) > this.coveredThrough) {
                this.pendingPrepared.set(Number(frame.sequence), frame.mutationId);
            } else if (frame.kind === 'COMMITTED') {
                this.pendingPrepared.delete(Number(frame.sequence));
            }
        }
        this.lastHash = this.frames.at(-1)?.frameHash || '0'.repeat(64);
        this.nextSequence = Math.max(Number(floorSequence) || 0,
            this.frames.reduce((value, frame) => Math.max(value, Number(frame.sequence) || 0), 0)) + 1;
    }

    #readFrames() {
        if (!fs.existsSync(this.filePath)) return [];
        const bytes = fs.readFileSync(this.filePath);
        const frames = [];
        let offset = 0;
        while (offset < bytes.length) {
            if (offset + 4 > bytes.length) throw new Error('The user-state recovery log has a truncated frame header.');
            const length = bytes.readUInt32BE(offset);
            offset += 4;
            if (length <= 0 || offset + length > bytes.length) throw new Error('The user-state recovery log has a truncated frame.');
            const frame = JSON.parse(zlib.gunzipSync(bytes.subarray(offset, offset + length)).toString('utf8'));
            offset += length;
            const claimed = frame.frameHash;
            const unsigned = { ...frame };
            delete unsigned.frameHash;
            if (frame.previousHash !== (frames.at(-1)?.frameHash || '0'.repeat(64)) || hash(stableJson(unsigned)) !== claimed) {
                throw new Error('The user-state recovery log checksum chain is invalid.');
            }
            frames.push(frame);
        }
        return frames;
    }

    #append(frame) {
        const unsigned = { ...frame, previousHash: this.lastHash };
        const complete = { ...unsigned, frameHash: hash(stableJson(unsigned)) };
        const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(complete)), { level: 6 });
        const header = Buffer.allocUnsafe(4);
        header.writeUInt32BE(compressed.length);
        const descriptor = fs.openSync(this.filePath, 'a');
        try {
            fs.writeSync(descriptor, header);
            fs.writeSync(descriptor, compressed);
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
        this.frames.push(complete);
        this.lastHash = complete.frameHash;
        return complete;
    }

    reserveSequence() {
        return this.nextSequence++;
    }

    prepare(sequence, mutationId, requestChecksum, changesets) {
        const encodedChangesets = changesets.map(item => ({ table: item.table,
            data: Buffer.from(item.data).toString('base64') }));
        this.#append({
            version: 2,
            kind: 'PREPARED',
            sequence,
            mutationId,
            requestChecksum,
            changesetChecksum: hash(stableJson(encodedChangesets)),
            changesets: encodedChangesets,
            at: Date.now(),
        });
        this.pendingPrepared.set(Number(sequence), mutationId);
        return sequence;
    }

    commit(sequence, mutationId, resultChecksum) {
        const frame = this.#append({
            version: 1,
            kind: 'COMMITTED',
            sequence,
            mutationId,
            resultChecksum,
            at: Date.now(),
        });
        this.pendingPrepared.delete(Number(sequence));
        return frame;
    }

    /** Finish bookkeeping only when the authoritative DB proves that PREPARED committed. */
    reconcileCommittedLedger(database) {
        const read = database.prepare('SELECT mutation_id, result_checksum FROM user_commit_ledger WHERE sequence = ?');
        for (const [sequence, mutationId] of this.pendingPrepared) {
            const row = read.get(sequence);
            if (!row) continue; // Rolled back or interrupted before SQLite commit.
            if (row.mutation_id !== mutationId) throw new Error(`Recovery ledger mismatch at sequence ${sequence}.`);
            this.commit(sequence, mutationId, row.result_checksum);
        }
    }

    hasCommit(sequence, mutationId) {
        return Number(sequence) <= this.coveredThrough || this.frames.some(frame => frame.kind === 'COMMITTED'
            && Number(frame.sequence) === Number(sequence) && frame.mutationId === mutationId);
    }

    committedChangesets() {
        const committed = new Set(this.frames.filter(frame => frame.kind === 'COMMITTED')
            .map(frame => `${frame.sequence}:${frame.mutationId}`));
        return this.frames.filter(frame => frame.kind === 'PREPARED' && frame.version >= 2
            && committed.has(`${frame.sequence}:${frame.mutationId}`)).sort((a, b) => a.sequence - b.sequence)
            .map(frame => {
                if (hash(stableJson(frame.changesets)) !== frame.changesetChecksum) {
                    throw new Error(`Recovery changeset ${frame.sequence} failed checksum verification.`);
                }
                return { ...frame, changesets: frame.changesets.map(item => ({
                    table: item.table, data: Buffer.from(item.data, 'base64'),
                })) };
            });
    }

    pruneThrough(sequence) {
        const floor = Number(sequence) || 0;
        const remaining = this.frames.filter(frame => Number(frame.sequence) > floor);
        let previousHash = '0'.repeat(64);
        const buffers = [];
        const rewritten = remaining.map(frame => {
            const unsigned = { ...frame, previousHash };
            delete unsigned.frameHash;
            const complete = { ...unsigned, frameHash: hash(stableJson(unsigned)) };
            previousHash = complete.frameHash;
            const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(complete)), { level: 6 });
            const header = Buffer.allocUnsafe(4);
            header.writeUInt32BE(compressed.length);
            buffers.push(header, compressed);
            return complete;
        });
        const temporary = `${this.filePath}.tmp`;
        fs.writeFileSync(temporary, Buffer.concat(buffers), { flush: true });
        fs.renameSync(temporary, this.filePath);
        this.coveredThrough = Math.max(this.coveredThrough, floor);
        fs.writeFileSync(this.coveragePath, JSON.stringify({ sequence: this.coveredThrough, at: Date.now() }), { flush: true });
        this.frames = rewritten;
        for (const sequence of this.pendingPrepared.keys()) {
            if (sequence <= floor) this.pendingPrepared.delete(sequence);
        }
        this.lastHash = rewritten.at(-1)?.frameHash || '0'.repeat(64);
        return { prunedThrough: floor, remainingFrames: rewritten.length };
    }

    getStatus() {
        const stats = fs.existsSync(this.filePath) ? fs.statSync(this.filePath) : { size: 0 };
        const committed = this.frames.filter(frame => frame.kind === 'COMMITTED').length;
        return { path: this.filePath, bytes: stats.size, frames: this.frames.length, committed,
            coveredThrough: this.coveredThrough, lastHash: this.lastHash };
    }
}
