import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MultihogStateError } from './errors.js';
import { buildGenerationProfileDraft, applyCompletionPreset, captureCompletionSampler } from '../../public/scripts/generation-client.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { resolveCurrentLocationPath } from '../../public/scripts/extensions/multihog/location-resolver.js';
import { normalizeLocationPath } from '../../public/scripts/multihog/location-path.js';
import { extractFooterLocation } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { registerVisualSubject } from './visual-subjects.js';
import { buildPortraitPayload } from './portrait-generation.js';
import { validateVisualReferences, visualReferenceBase } from './visual-references.js';
import { credentialConfigPaths } from '../../public/scripts/multihog/configuration-policy.js';
import { buildLocationPath } from '../lorebooks/location-tree.js';

const fail = (message, code = 'SCENE_ART_CONFIGURATION_INVALID') => { throw new MultihogStateError(message, code, 409); };
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

/** Resolve from committed provider settings, never the Narrator's combat override or a live browser. */
export function sceneArtProfile(repository, settings) {
    const database = repository.database;
    const document = database.prepare("SELECT payload, checksum FROM documents WHERE document_type = 'native-settings' AND document_key = 'current'").get();
    if (document && hash(document.payload) !== document.checksum) fail('Native configuration failed verification.', 'COMPONENT_CORRUPT');
    const native = document ? JSON.parse(document.payload) : {};
    const source = settings.portraitConnectionSource || 'default';
    let profile;
    if (source === 'default') profile = buildGenerationProfileDraft(native);
    else if (source === 'profile') {
        const row = database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?').get(settings.portraitConnectionProfileId || '');
        if (row) profile = { id: row.id, name: row.name, provider: row.provider, revision: row.revision,
            config: JSON.parse(row.config_json), secretRefs: JSON.parse(row.secret_refs_json) };
    }
    if (!profile) fail('The scene-art connection is unavailable.');
    const presetName = settings.portraitCompletionPresetId || '';
    if (presetName) {
        if (typeof presetName !== 'string' || presetName.length > 160 || /[\\/\x00-\x1f]/.test(presetName) || ['.', '..'].includes(presetName)) fail('The scene-art preset name is invalid.');
        const directory = path.resolve(repository.userRoot, 'OpenAI Settings');
        const file = path.resolve(directory, `${presetName}.json`);
        if (path.dirname(file) !== directory || !fs.existsSync(file)) fail('The scene-art preset is unavailable.');
        const realDirectory = fs.realpathSync(directory), realFile = fs.realpathSync(file);
        if (realDirectory !== path.join(fs.realpathSync(repository.userRoot), 'OpenAI Settings')
            || path.dirname(realFile) !== realDirectory || fs.statSync(realFile).size > 2 * 1024 * 1024) fail('The scene-art preset is outside its settings directory or too large.');
        const preset = JSON.parse(fs.readFileSync(realFile, 'utf8'));
        profile.config = applyCompletionPreset(profile.config, captureCompletionSampler(preset));
    }
    if (credentialConfigPaths(profile.config).length) fail('Scene-art profiles must contain secret references, not credentials.');
    return structuredClone(profile);
}

function extractSceneLocation(database, chatId, maxOrdinal, trackerValue, includeHidden) {
    let location = '';
    const rows = maxOrdinal == null
        ? database.prepare('SELECT payload_json, payload_checksum FROM chat_messages WHERE chat_id = ? ORDER BY ordinal DESC LIMIT 100').all(chatId)
        : database.prepare('SELECT payload_json, payload_checksum FROM chat_messages WHERE chat_id = ? AND ordinal <= ? ORDER BY ordinal DESC LIMIT 100').all(chatId, maxOrdinal);
    for (const row of rows) {
        if (hash(row.payload_json) !== row.payload_checksum) fail('Chat input failed verification.', 'COMPONENT_CORRUPT');
        const message = JSON.parse(row.payload_json);
        if (message.is_user || message.is_system || (message.is_hidden && !includeHidden)) continue;
        location = extractFooterLocation(message.mes || message.content || '');
        if (location) break;
    }
    if (!location) location = String(trackerValue.currentMemo || '').match(/Location:\s*([^)\n]+)/i)?.[1]?.trim() || '';
    return location;
}

function buildPreparedSceneArt(repository, { chatId, generationId = null, origin = null, variantId = null, requireMissingImage = false }) {
    const database = repository.database;
    const global = repository.getStoredComponent('global', 'current', 'global-config');
    const settings = resolvePromptSettings(global.value);
    if (!settings.enabled || !settings.portraitAutoGenerateSceneView || !settings.locationImages || settings.enablePortraits === false) return null;
    const campaign = repository.getStoredComponent('campaign', chatId, 'campaign-config');
    const tracker = repository.getStoredComponent('campaign', chatId, 'tracker');
    const visual = repository.getStoredComponent('campaign', chatId, 'visual');
    const scopeId = campaign.value.lorebookScopeId || chatId;
    const catalog = database.prepare(`SELECT e.id, e.public_id, e.category, e.label, e.parent_id FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id
        WHERE s.scope_id = ? AND e.category = 'LOC' AND COALESCE(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') <> 'true' ORDER BY e.id`)
        .all(scopeId)
        .map(row => ({ ...row, path: buildLocationPath(database, row) }));
    const location = extractSceneLocation(database, chatId, origin?.ordinal ?? null, tracker.value, Boolean(settings.routerIncludeHidden));
    if (!location) return null;
    const scope = database.prepare('SELECT state_json FROM scope_state WHERE scope_id = ?').get(scopeId);
    const state = JSON.parse(scope?.state_json || '{}');
    const active = new Set([...(state.activeRouterKeys || []), ...(state.activeWorldKeys || []), ...(state.pinnedRouterKeys || [])]);
    const resolved = resolveCurrentLocationPath(location, catalog.map(row => row.path), { activeLocPaths: catalog.filter(row => active.has(row.public_id)).map(row => row.path) });
    const matches = resolved ? catalog.filter(row => normalizeLocationPath(row.path) === resolved) : [];
    if (matches.length > 1) fail('The scene location has multiple scoped identities.', 'AMBIGUOUS_LOCATION');

    const entryId = matches.length === 1 ? matches[0].public_id : null;
    const sceneKey = entryId ? null : normalizeLocationPath(location);
    if (!entryId && !sceneKey) return null;

    const existingSubject = entryId
        ? database.prepare("SELECT id FROM multihog_visual_subjects WHERE chat_id = ? AND source_kind = 'lore' AND source_key = ?").get(chatId, entryId)
        : database.prepare("SELECT id FROM multihog_visual_subjects WHERE chat_id = ? AND source_kind = 'scene' AND source_key = ?").get(chatId, sceneKey);
    const references = visual.value.visualReferences || {};
    validateVisualReferences(database, chatId, references);
    const cadence = visual.value.sceneArtCadence || {};
    const hasImage = existingSubject && Boolean(references[existingSubject.id]);
    if (requireMissingImage) {
        if (hasImage) return null;
    } else {
        const previous = cadence.messageId ? database.prepare('SELECT ordinal FROM chat_messages WHERE chat_id = ? AND message_id = ?').get(chatId, cadence.messageId) : null;
        const outputs = previous && origin ? database.prepare(`SELECT count(*) n FROM chat_messages WHERE chat_id = ? AND ordinal > ? AND ordinal <= ?
            AND COALESCE(json_extract(payload_json, '$.is_user'), 0) != 1 AND COALESCE(json_extract(payload_json, '$.is_system'), 0) != 1`).get(chatId, previous.ordinal, origin.ordinal).n : 0;
        const intervalDue = settings.portraitRealtimeTriggerMode === 'every_n_outputs' && outputs >= Math.max(1, Math.floor(Number(settings.portraitRealtimeEveryNOutputs) || 1));
        if (hasImage && (settings.portraitRealtimeTriggerMode === 'location_enter'
            || (cadence.subjectId === existingSubject.id && !intervalDue))) return null;
    }
    if (existingSubject && database.prepare(`SELECT 1 FROM multihog_image_jobs WHERE chat_id = ? AND status IN ('queued', 'running', 'waiting_retry')
        AND json_extract(request_json, '$.target.subjectId') = ? LIMIT 1`).get(chatId, existingSubject.id)) return null;
    const subject = registerVisualSubject(database, chatId, entryId ? { kind: 'location', entryId } : { kind: 'location', label: sceneKey });
    const profile = sceneArtProfile(repository, settings);
    const inputRevisions = { global: global.revision, campaign: campaign.revision, tracker: tracker.revision, visual: visual.revision };
    const payload = buildPortraitPayload({ kind: 'visual-prompt', mode: 'location', subjectId: subject.id, subjectChecksum: subject.checksum },
        { ...global.value, ...campaign.value }, '', { database, userRoot: repository.userRoot, chatId,
            components: { tracker, visual }, inputRevisions });
    return { visualRevision: visual.revision, cadence: { subjectId: subject.id, messageId: origin?.message_id || null },
        request: { automatic: true, generationId, source: settings.portraitGeneratorSource || 'pollinations',
            model: settings.pollinationsModel || 'flux', allowFallback: false,
            target: { subjectId: subject.id, subjectChecksum: subject.checksum }, targetBase: visualReferenceBase(references, subject.id),
            referenceSchema: 2, variantId, inputRevisions,
            promptRequest: { profile, messages: payload.messages, policy: payload.policy } } };
}

/** Called only under the final owning writer lock; the complete prompt is frozen before any provider call. */
export function prepareSceneArt(repository, run) {
    const database = repository.database;
    if (!run.assistantMessageId) return null;
    if (database.prepare("SELECT 1 FROM multihog_image_jobs WHERE mutation_id = ? LIMIT 1").get(`scene-art:${run.id}`)) return null;
    const origin = database.prepare('SELECT message_id, ordinal FROM chat_messages WHERE chat_id = ? ORDER BY ordinal DESC LIMIT 1').get(run.chatId);
    if (origin?.message_id !== run.assistantMessageId) return null;
    const variantId = database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?').get(origin.message_id)?.variant_id || null;
    if (!variantId || variantId !== run.selectedVariantId) return null;
    return buildPreparedSceneArt(repository, { chatId: run.chatId, generationId: run.id, origin, variantId, requireMissingImage: false });
}

/** Prepare scene art immediately for the current campaign location (e.g. when Real-Time Mode is enabled). */
export function prepareCurrentSceneArt(repository, { chatId }) {
    const database = repository.database;
    const origin = database.prepare(`SELECT message_id, ordinal FROM chat_messages WHERE chat_id = ?
        AND COALESCE(json_extract(payload_json, '$.is_user'), 0) != 1
        AND COALESCE(json_extract(payload_json, '$.is_system'), 0) != 1
        ORDER BY ordinal DESC LIMIT 1`).get(chatId) || null;
    const variantId = origin
        ? database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?').get(origin.message_id)?.variant_id || null
        : null;
    return buildPreparedSceneArt(repository, { chatId, generationId: null, origin, variantId, requireMissingImage: true });
}
