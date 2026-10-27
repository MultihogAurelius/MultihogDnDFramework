import crypto from 'node:crypto';
import { buildGenerationProfileDraft } from '../../public/scripts/generation-client.js';
import { MultihogStateError, MultihogRevisionConflictError } from './errors.js';
import { credentialConfigPaths } from '../../public/scripts/multihog/configuration-policy.js';

/** Read only an acknowledged native configuration; never return its unrelated settings. */
export function readNativeGenerationProfile(repository, { expectedRevision } = {}) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new MultihogStateError('An acknowledged native settings revision is required.', 'REVISION_CONTRACT_REQUIRED', 428);
    }
    const row = repository.database.prepare(`SELECT revision, payload, checksum FROM documents
        WHERE document_type = 'native-settings' AND document_key = 'current'`).get();
    if (Number(row?.revision || 0) !== expectedRevision) {
        throw new MultihogRevisionConflictError(expectedRevision, Number(row?.revision || 0));
    }
    if (crypto.createHash('sha256').update(row.payload).digest('hex') !== row.checksum) {
        throw new MultihogStateError('Native settings failed verification.', 'COMPONENT_CORRUPT', 503);
    }
    const draft = buildGenerationProfileDraft(JSON.parse(row.payload));
    if (!draft) throw new MultihogStateError('Select a supported Chat Completion connection first.', 'GENERATION_PROFILE_UNAVAILABLE', 409);
    if (credentialConfigPaths(draft.config).length) {
        throw new MultihogStateError('Use the native secret authority instead of credentials in connection URLs.', 'SECRET_VALUE_REJECTED', 400);
    }
    return { provider: draft.provider, config: draft.config, secretRefs: draft.secretRefs, nativeSettingsRevision: expectedRevision };
}
