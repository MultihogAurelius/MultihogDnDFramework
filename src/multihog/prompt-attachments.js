import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { USER_DIRECTORY_TEMPLATE } from '../constants.js';
import { MultihogStateError } from './errors.js';
import { getCompletionMediaSupport } from '../../public/scripts/multihog/completion-media.js';

const MAX_FILE_BYTES = 32 * 1024;
const MAX_SNAPSHOT_BYTES = 128 * 1024;
const MAX_REFERENCES = 32;

function readUpload(filename, maxBytes) {
    try {
        if (fs.realpathSync(filename) !== filename || !fs.lstatSync(filename).isFile()) return null;
        const fd = fs.openSync(filename, 'r');
        try {
            if (fs.fstatSync(fd).size > maxBytes) return null;
            const buffer = Buffer.alloc(maxBytes + 1);
            const length = fs.readSync(fd, buffer);
            return length > maxBytes ? null : buffer.subarray(0, length);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return null;
    }
}

function readAttachment(directory, url, maxBytes) {
    if (typeof url !== 'string' || !/^\/user\/files\/[\w.-]+\.txt$/i.test(url)) return '';
    const bytes = readUpload(path.join(directory, url.slice('/user/files/'.length)), maxBytes);
    try {
        return bytes ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : '';
    } catch {
        return '';
    }
}

const MAX_MEDIA_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA = 4;
const mediaDigest = bytes => createHash('sha256').update(bytes).digest('hex');
const MEDIA_CONFIG = { image: 'inlineImages', audio: 'inlineAudio', video: 'inlineVideo' };

function readMedia(userRoot, url, type) {
    if (typeof url !== 'string' || !/^\/user\/images\/(?:[^/\\:%?#[\]<>|*"\x00-\x1f]+\/)?[\w.-]+\.(png|jpe?g|webp|wav|mp3|mp4|webm)$/i.test(url)) return null;
    if (url.split('/').some(segment => segment === '.' || segment === '..')) return null;
    const bytes = readUpload(path.join(userRoot, url.slice(1)), MAX_MEDIA_BYTES);
    if (!bytes) return null;
    let mime;
    if (type === 'image') mime = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ? 'image/png'
        : bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex')) ? 'image/jpeg'
            : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : null;
    if (type === 'audio') {
        if (/\.wav$/i.test(url) && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE') mime = 'audio/wav';
        if (/\.mp3$/i.test(url) && (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) mime = 'audio/mpeg';
    }
    if (type === 'video') {
        if (/\.mp4$/i.test(url) && bytes.toString('ascii', 4, 8) === 'ftyp') mime = 'video/mp4';
        if (/\.webm$/i.test(url) && bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex'))) mime = 'video/webm';
    }
    return mime ? { bytes, mime } : null;
}

export function capturePromptMedia(userRoot, messages, profile) {
    const config = profile.config || {};
    const capabilities = getCompletionMediaSupport(profile.provider, config.model);
    const supported = new Set(Object.entries(MEDIA_CONFIG).filter(([type, flag]) => (capabilities[type] ?? config[flag]) === true)
        .map(([type]) => type));
    if (!supported.size) return;
    const root = fs.realpathSync(userRoot);
    let remaining = MAX_MEDIA;
    for (const message of messages.slice().reverse()) {
        if (!message.payload?.is_user || !Array.isArray(message.payload.extra?.media)) continue;
        for (const media of message.payload.extra.media.slice(0, MAX_REFERENCES)) {
            if (!supported.has(media?.type)) continue;
            const upload = readMedia(root, media.url, media.type);
            if (!upload) continue;
            (message.promptMedia ||= []).push({ type: media.type, url: media.url, checksum: mediaDigest(upload.bytes) });
            if (--remaining === 0) return;
        }
    }
}

export function resolvePromptMedia(userRoot, references) {
    if (!references?.length) return [];
    const root = fs.realpathSync(userRoot);
    return references.map(reference => {
        const type = reference.type || 'image';
        const upload = readMedia(root, reference.url, type);
        if (!upload || mediaDigest(upload.bytes) !== reference.checksum) {
            throw new MultihogStateError('Media in the frozen prompt is missing or changed.', 'PROMPT_MEDIA_CHANGED', 409);
        }
        const data = upload.bytes.toString('base64');
        if (type === 'audio') return { type: 'input_audio', input_audio: { data, format: upload.mime === 'audio/wav' ? 'wav' : 'mp3' } };
        const partType = type === 'image' ? 'image_url' : 'video_url';
        return { type: partType, [partType]: { url: `data:${upload.mime};base64,${data}` } };
    });
}
/** Freeze recent native text uploads into the owning messages before dispatch. */
export function capturePromptAttachments(userRoot, messages) {
    const directory = path.join(fs.realpathSync(userRoot), USER_DIRECTORY_TEMPLATE.files);
    let remaining = MAX_SNAPSHOT_BYTES;
    let references = MAX_REFERENCES;
    for (const message of messages.slice().reverse()) {
        const files = message.payload?.extra?.files;
        if (!Array.isArray(files)) continue;
        const sections = [];
        for (const file of files) {
            if (references <= 0 || remaining <= 0) break;
            references--;
            const content = readAttachment(directory, file?.url, Math.min(remaining, MAX_FILE_BYTES));
            if (!content) continue;
            remaining -= Buffer.byteLength(content);
            const name = String(file.name || 'Attachment').replace(/[\r\n]/g, ' ').slice(0, 120);
            sections.push(`[Attachment: ${name}]\n${content}\n[/Attachment]`);
        }
        if (sections.length) message.attachmentText = sections.join('\n\n');
        if (references <= 0 || remaining <= 0) break;
    }
}
