import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { inspectVisualSelector, registerVisualSubject } from './visual-subjects.js';
import { validateVisualReferences } from './visual-references.js';
import { externalizeVisualImports } from './managed-media.js';
import { readVariantEffect } from './variant-effects.js';
import { commitGenerationMutation } from './generation-transaction.js';
import { recordLifecycleEvent } from './lifecycle-events.js';

const fields = ['customPortraits', 'customLocationImages'];
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const invalid = (message, code = 'VISUAL_CONVERSION_REQUIRED') => {
    throw new MultihogStateError(message, code, 409);
};

export function visualConversionManifest(inspected) {
    return inspected.plans.map(plan => ({ chatId: plan.chatId, revision: plan.document.revision,
        checksum: plan.document.checksum, sourceChecksum: hash(JSON.stringify(plan.references.map(item => ({
            field: item.field, label: item.label, reason: item.reason, sourceKind: item.source?.sourceKind,
            sourceKey: item.source?.sourceKey, source: item.source?.source,
        })))) }));
}

/** No subjects, receipts or media are allocated by inspection. Prose/URLs stay private. */
export function inspectVisualReferenceConversion(repository) {
    const database = repository.database;
    const plans = [];
    for (const row of database.prepare("SELECT scope_id, payload, checksum, revision FROM multihog_components WHERE scope_type='campaign' AND component_name='visual' ORDER BY scope_id").all()) {
        let value;
        try {
            if (hash(row.payload) !== row.checksum) throw new Error('checksum');
            value = JSON.parse(row.payload);
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('shape');
        } catch { invalid('A retained visual document failed verification.', 'VISUAL_CONVERSION_CORRUPT'); }
        const document = { revision: row.revision, checksum: row.checksum, value };
        const chatExists = Boolean(database.prepare('SELECT 1 FROM chats WHERE id=?').get(row.scope_id));
        const references = [];
        for (const field of fields) {
            const map = document.value[field] || {};
            if (typeof map !== 'object' || Array.isArray(map)) invalid('A stored legacy image map is malformed.', 'VISUAL_CONVERSION_CORRUPT');
            for (const [label, reference] of Object.entries(map)) {
                if (typeof reference !== 'string' || !reference) invalid('A stored legacy image reference is malformed.', 'VISUAL_CONVERSION_CORRUPT');
                let source = null, reason = null;
                try {
                    if (!chatExists) reason = 'CAMPAIGN_UNAVAILABLE';
                    else source = inspectVisualSelector(database, row.scope_id, { kind: field === 'customLocationImages' ? 'location' : 'character', label });
                }
                catch (error) {
                    if (!['VISUAL_SUBJECT_UNAVAILABLE', 'VISUAL_SUBJECT_AMBIGUOUS'].includes(error.code)) throw error;
                    reason = error.code;
                }
                references.push({ field, label, reference, source, reason });
            }
        }
        if (references.length || fields.some(field => Object.hasOwn(document.value, field))) plans.push({ chatId: row.scope_id, chatExists, document, references });
    }
    // Old name-based history cannot be silently reinterpreted using today's label.
    // Leave it intact until its historical ownership can be converted explicitly.
    const historical = [];
    for (const row of database.prepare('SELECT variant_id, chat_id FROM multihog_variant_effect_sets').all()) {
        const effect = readVariantEffect(database, row.variant_id);
        if (Object.keys(effect?.components?.visual?.fields || {}).some(path => fields.includes(path.split('.')[0]))) historical.push(row.variant_id);
    }
    return { plans, historical, summary: { documents: plans.length,
        references: plans.reduce((n, plan) => n + plan.references.length, 0),
        resolved: plans.reduce((n, plan) => n + plan.references.filter(item => item.source).length, 0),
        unassigned: plans.reduce((n, plan) => n + plan.references.filter(item => !item.source).length, 0),
        historicalEffectSets: historical.length } };
}

/** Offline caller supplies a verified backup and owns exclusive maintenance access. */
export function convertVisualReferences(repository, { mutationId, expectedDocuments }) {
    if (typeof mutationId !== 'string' || !mutationId || !Array.isArray(expectedDocuments)) throw new TypeError('A conversion mutation and checked document manifest are required.');
    return commitGenerationMutation(repository, { mutationId,
        request: { action: 'visual.references.convert', expectedDocuments }, apply: () => {
            const database = repository.database;
            if (database.prepare("SELECT 1 FROM multihog_generation_jobs WHERE status IN ('queued','running','waiting_retry') LIMIT 1").get()
                || database.prepare("SELECT 1 FROM multihog_utility_runs WHERE status IN ('queued','running','waiting_retry') LIMIT 1").get()
                || database.prepare("SELECT 1 FROM multihog_image_jobs WHERE status IN ('queued','running','waiting_retry') LIMIT 1").get()) {
                invalid('Pending jobs must be settled before visual conversion.', 'VISUAL_CONVERSION_BUSY');
            }
            const inspected = inspectVisualReferenceConversion(repository);
            if (inspected.historical.length) invalid('Retained name-based visual effects require historical identity conversion.', 'VISUAL_HISTORY_CONVERSION_REQUIRED');
            const manifest = visualConversionManifest(inspected);
            if (JSON.stringify(manifest) !== JSON.stringify(expectedDocuments)) invalid('Stored visual documents changed after inspection.', 'VISUAL_CONVERSION_CONFLICT');
            const result = { convertedDocuments: 0, assignedReferences: 0, unassignedReferences: 0, revisions: {} };
            const now = Date.now();
            for (const plan of inspected.plans) {
                const references = { ...(plan.document.value.visualReferences || {}) };
                const unassigned = { ...(plan.document.value.unassignedVisualReferences || {}) };
                const groups = new Map();
                for (const item of plan.references) {
                    const key = item.source ? `${item.source.sourceKind}:${item.source.sourceKey}` : null;
                    if (key) groups.set(key, [...(groups.get(key) || []), item]);
                }
                for (const item of plan.references) {
                    let reason = item.reason;
                    let subject = null;
                    if (item.source) {
                        const key = `${item.source.sourceKind}:${item.source.sourceKey}`;
                        if (groups.get(key).length > 1) reason = 'MULTIPLE_LEGACY_REFERENCES';
                        else {
                            subject = registerVisualSubject(database, plan.chatId, { kind: item.field === 'customLocationImages' ? 'location' : 'character', label: item.label });
                            if (Object.hasOwn(references, subject.id)) reason = 'CANONICAL_REFERENCE_EXISTS';
                        }
                    }
                    if (reason) {
                        unassigned[crypto.randomUUID()] = { field: item.field, label: item.label, reference: item.reference, reason };
                        result.unassignedReferences++;
                    } else { references[subject.id] = item.reference; result.assignedReferences++; }
                }
                if (plan.chatExists) validateVisualReferences(database, plan.chatId, references, { allowDeleted: true });
                else if (Object.keys(references).length) invalid('Orphaned canonical references require identity review.', 'VISUAL_CONVERSION_CORRUPT');
                const value = externalizeVisualImports(database, { ...plan.document.value, visualReferences: references, unassignedVisualReferences: unassigned });
                for (const field of [...fields, 'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId']) delete value[field];
                const payload = JSON.stringify(value), revision = plan.document.revision + 1;
                database.prepare("UPDATE multihog_components SET payload=?, checksum=?, revision=?, mutation_id=?, updated_at=? WHERE scope_type='campaign' AND scope_id=? AND component_name='visual'")
                    .run(payload, hash(payload), revision, mutationId, now, plan.chatId);
                result.convertedDocuments++;
                result.revisions[plan.chatId] = revision;
                recordLifecycleEvent(database, { type: 'campaign:changed', chatId: plan.chatId,
                    componentRevisions: { visual: revision }, mutationId, payload: { conversion: 'visual-reference-uuid' } });
            }
            return result;
        } });
}
