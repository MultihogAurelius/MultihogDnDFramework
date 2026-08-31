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
    constructor(userRoot) {
        this.directory = path.join(userRoot, 'backups', 'user-state-recovery');
        this.filePath = path.join(this.directory, 'current.redo');
        fs.mkdirSync(this.directory, { recursive: true });
        this.frames = this.#readFrames();
        this.lastHash = this.frames.at(-1)?.frameHash || '0'.repeat(64);
        this.nextSequence = this.frames.reduce((value, frame) => Math.max(value, Number(frame.sequence) || 0), 0) + 1;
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

    prepare(mutationId, payload) {
        const sequence = this.nextSequence++;
        const serialized = stableJson(payload);
        this.#append({
            version: 1,
            kind: 'PREPARED',
            sequence,
            mutationId,
            payloadChecksum: hash(serialized),
            payload,
            at: Date.now(),
        });
        return sequence;
    }

    commit(sequence, mutationId, resultChecksum) {
        return this.#append({
            version: 1,
            kind: 'COMMITTED',
            sequence,
            mutationId,
            resultChecksum,
            at: Date.now(),
        });
    }

    hasCommit(sequence, mutationId) {
        return this.frames.some(frame => frame.kind === 'COMMITTED'
            && Number(frame.sequence) === Number(sequence) && frame.mutationId === mutationId);
    }

    getStatus() {
        const stats = fs.existsSync(this.filePath) ? fs.statSync(this.filePath) : { size: 0 };
        const committed = this.frames.filter(frame => frame.kind === 'COMMITTED').length;
        return { path: this.filePath, bytes: stats.size, frames: this.frames.length, committed, lastHash: this.lastHash };
    }
}
