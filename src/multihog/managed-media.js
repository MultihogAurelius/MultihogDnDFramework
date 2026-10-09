import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';

export const MANAGED_MEDIA_LIMIT = 512 * 1024 * 1024;
export const IMPORT_IMAGE_LIMIT = 8 * 1024 * 1024;

/** Decode a bounded, canonical image envelope. Never fetch an imported URL. */
export function decodeImageImport(dataUrl) {
    if (typeof dataUrl !== 'string' || dataUrl.length > Math.ceil(IMPORT_IMAGE_LIMIT / 3) * 4 + 64) {
        throw new MultihogStateError('Imported images are limited to 8 MB.', 'IMAGE_TOO_LARGE', 413);
    }
    const match = dataUrl.match(/^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) throw new MultihogStateError('A base64 PNG, JPEG, WebP, or GIF image is required.', 'INVALID_IMAGE_REQUEST', 400);
    const content = Buffer.from(match[2], 'base64');
    if (!content.length || content.length > IMPORT_IMAGE_LIMIT || content.toString('base64') !== match[2]) {
        throw new MultihogStateError('Invalid or oversized image encoding.', 'INVALID_IMAGE_REQUEST', 400);
    }
    return { content, contentType: `image/${match[1]}` };
}

/** Caller owns the synchronous, recovery-covered transaction. Bytes are never auto-deleted. */
export function storeManagedMedia(database, image, { limit = MANAGED_MEDIA_LIMIT, now = Date.now() } = {}) {
    const checksum = crypto.createHash('sha256').update(image.content).digest('hex');
    const existing = database.prepare('SELECT content_type FROM multihog_image_media WHERE checksum = ?').get(checksum);
    if (existing && existing.content_type !== image.contentType) {
        throw new MultihogStateError('Identical image bytes have conflicting media types.', 'IMAGE_TYPE_CONFLICT', 409);
    }
    if (!existing) {
        const bytes = database.prepare('SELECT coalesce(sum(length(content)), 0) AS bytes FROM multihog_image_media').get().bytes;
        if (bytes + image.content.length > limit) {
            throw new MultihogStateError('Managed image storage has reached its user quota.', 'IMAGE_MEDIA_LIMIT', 413);
        }
        database.prepare('INSERT INTO multihog_image_media VALUES (?, ?, ?, ?)').run(checksum, image.contentType, image.content, now);
    }
    return { reference: `/api/multihog/images/media/${checksum}`, checksum, bytes: image.content.length };
}

/** Resolve only explicit visual maps, preserving all unrelated extension fields. */
export function externalizeVisualImports(database, value) {
    for (const field of ['customPortraits', 'customLocationImages']) {
        for (const [key, reference] of Object.entries(value[field] || {})) {
            if (typeof reference === 'string' && reference.startsWith('data:image/')) {
                value[field][key] = storeManagedMedia(database, decodeImageImport(reference)).reference;
            }
        }
    }
    return value;
}
