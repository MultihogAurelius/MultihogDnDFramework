import fs from 'node:fs';
import path from 'node:path';
import { USER_DIRECTORY_TEMPLATE } from '../constants.js';

const MAX_FILE_BYTES = 32 * 1024;
const MAX_SNAPSHOT_BYTES = 128 * 1024;
const MAX_REFERENCES = 32;

function readAttachment(directory, url, maxBytes) {
    if (typeof url !== 'string' || !/^\/user\/files\/[\w.-]+\.txt$/i.test(url)) return '';
    const filename = path.join(directory, url.slice('/user/files/'.length));
    try {
        if (fs.realpathSync(filename) !== filename || !fs.lstatSync(filename).isFile()) return '';
        const fd = fs.openSync(filename, 'r');
        try {
            if (fs.fstatSync(fd).size > maxBytes) return '';
            const buffer = Buffer.alloc(maxBytes + 1);
            const length = fs.readSync(fd, buffer);
            if (length > maxBytes) return '';
            return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return '';
    }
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
