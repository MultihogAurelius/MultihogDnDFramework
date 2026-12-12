import crypto from 'node:crypto';
import { cancelExpiredProviderAccounting, recordProviderAccounting, readProviderAccounting } from './provider-accounting-store.js';
import { readNativeGenerationProfile } from './native-profile-capture.js';
import { reconcileMemoActorBindings, memoHistoryValue, memoHistoryText, decodeMemoHistory, prepareMemoActorRename, validateMemoActorBindings } from './memo-actors.js';
import { appendCompanionTranscript, assertNoCompanionRun, finishCompanionRun, saveCompanionProgress } from './companion-run.js';
import { releaseAbortedNarratorToolEffects } from './narrator-tool-store.js';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { MULTIHOG_COMPONENTS, stateAuthorityForKey } from '../../public/scripts/multihog/schema-registry.js';
import { getRegisteredRecoveryLog } from '../user-state/recovery-log-registry.js';
import { userStateDatabasePath } from '../user-state/paths.js';
import { userStateQuickCheckFailures } from '../user-state/quick-check.js';
import {
    MultihogMutationReuseError,
    MultihogRevisionConflictError,
    MultihogStateError,
} from './errors.js';
import { ensureMultihogSchema } from './schema.js';
import { EVOLUTION_SANDBOX_COMPONENTS, inspectEditableMap, prepareEvolutionSandbox } from './evolution-sandbox.js';
import { inspectWorldHistory, prepareWorldHistoryPurge, worldHistoryToken } from './world-history.js';
import { captureEvolutionLeaves, recordEvolutionHistory, listEvolutionHistory, prepareEvolutionHistory } from './evolution-history.js';
import { commitGenerationMutation } from './generation-transaction.js';
import { commitNarratorMessage } from '../chat-state/message-store.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { isSelectedVariantForChat, recordComponentEffect, recordLoreEffect } from './variant-effects.js';
import { sanitizeScopeState, writeScopeStateWithinTransaction } from '../lorebooks/scope-state.js';
import { composePromptContributions } from '../../public/scripts/multihog/prompt-snapshot.js';
import { buildDiceToolDefinitions } from '../../public/scripts/multihog/dice-tool-contract.js';
import { loadPromptSources, resolveNarratorName } from './prompt-sources.js';
import { capturePromptAttachments, capturePromptMedia } from './prompt-attachments.js';
import { measurePromptSnapshot } from './prompt-accounting.js';
import { SECRET_KEYS } from '../secret-keys.js';
import { recordLifecycleEvent } from './lifecycle-events.js';
import { ImageJobRepository } from './image-jobs.js';
import { externalizeVisualImports, externalizeLibraryImports, externalizeMapThemeImports } from './managed-media.js';
import { prepareNpcLibraryOperations } from './npc-library.js';
import { readVisualSubject } from './visual-subjects.js';
import { applyVisualReference, projectVisualReferences, validateVisualReferences } from './visual-references.js';
import { validateUtilityIntentRequest } from './utility-intents.js';
import { applyGameSystemDraft, validateGameSystemDraft, applyGameSystemAction, validateGameSystemAction, removeGameSystemReferences } from './game-system-approval.js';
import { applyCustomFieldDraft } from './custom-field-approval.js';
import { applyCartridgeLoad, validateCartridgeLoad } from './cartridge-load.js';
import { applyCartridgeOperation, validateCartridgeOperation } from './cartridge-library.js';
import { getFactoryCartridgePayload } from '../../public/scripts/extensions/multihog/src/state/factory-and-diff.js';
import { removeChatSetupCatalogEntries } from '../../public/scripts/extensions/multihog/src/state/chat-setup.js';
import { applyCustomModuleOperations, remapCustomModuleReferences, removeCustomModuleMemoBlocks, validateCustomModuleOperations } from './custom-module-actions.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { applyControlRoomOperations, validateControlRoomOperations, CONTROL_ROOM_GLOBAL_FIELDS, CONTROL_ROOM_CAMPAIGN_FIELDS } from '../../public/scripts/multihog/control-room-contract.js';
import { inspectNpcDestination, validateNpcDraft } from './npc-creation.js';
import { applyLoreEntryIntent, validateLoreEntryIntent } from './lore-entry-intents.js';
import { createSkeletonOperation, inspectSkeletonCreation, validateSkeletonCreation } from './world-skeleton.js';
import { readCampaignMaps, readPresentSceneNpcs } from './campaign-lore-views.js';
import { inspectEvolutionSitePreferences, validateEvolutionSiteIntent, prepareEvolutionSiteIntent } from './evolution-site-preferences.js';
import { inspectSkeletonSources, validateSkeletonSourceIntent, prepareSkeletonSourceIntent, SKELETON_SOURCE_FIELDS } from './skeleton-source-preferences.js';
import { pruneVariantEffectData } from './effect-retention.js';
import { invalidAgentPolicy } from '../../public/scripts/multihog/agent-policy-contract.js';
import { invalidRngConfiguration } from '../../public/scripts/multihog/rng-configuration-contract.js';
import { validNarratorDefaults } from '../../public/scripts/multihog/narrator-defaults.js';
import { invalidPortraitPromptConfiguration } from '../../public/scripts/multihog/portrait-prompt-contract.js';
import { invalidImagePreferences } from '../../public/scripts/multihog/image-preferences-contract.js';
import { invalidSectionPreferences } from '../../public/scripts/multihog/section-preferences.js';
import { invalidCalendarConfiguration } from '../../public/scripts/multihog/calendar-configuration-contract.js';
import { invalidModuleEditorConfiguration } from '../../public/scripts/multihog/module-editor-contract.js';
import { invalidCharacterCreatorConfiguration } from '../../public/scripts/multihog/character-creator-contract.js';
import { invalidFullViewPreference, invalidPanelConfiguration } from '../../public/scripts/multihog/general-configuration-contract.js';
import { prepareCyoaIntent, validateCyoaIntent, invalidCyoaConfiguration } from '../../public/scripts/multihog/cyoa-configuration-contract.js';
import { prepareMapThemeIntent, validateMapThemeIntent, invalidMapThemeConfiguration } from '../../public/scripts/multihog/map-theme-contract.js';
import { invalidConnectionPreferences } from '../../public/scripts/multihog/connection-preferences-contract.js';
import { trackerModulePanelSettings, validateTrackerModuleOperation, trackerModuleOperations } from '../../public/scripts/multihog/tracker-module-panel-contract.js';
import { NPC_CARD_DEFAULTS, NPC_CARD_FIELDS, validateNpcCardChanges, invalidNpcCardPreferences } from '../../public/scripts/multihog/npc-card-preferences.js';
import { invalidRelationshipPreferences } from '../../public/scripts/multihog/relationship-preferences.js';
import { inspectNpcRelationship, validateNpcRelationshipRequest, npcRelationshipOperations, RELATIONSHIP_INSPECTION_FIELDS } from './npc-relationships.js';
import { prepareLoreDefinitionOperation, validateLoreDefinitionOperation } from '../../public/scripts/multihog/lore-definition-contract.js';
import { inspectPromptRelease, validatePromptRelease, validatePromptReset, preparePromptRelease } from './prompt-release.js';
import { resolveCreatedRelationshipWrites } from './lorebook-initial-relationships.js';
import { credentialConfigPaths, stripRetiredConnections, STRUCTURAL_CATALOG_FIELDS } from '../../public/scripts/multihog/configuration-policy.js';
import { HISTORY_RETENTION_BYTES, pruneHistoryWithinTransaction } from '../user-state/history-retention.js';
import { captureTrackerMaps, historyChecksum, historyRows, readHistoryBlob, recordTrackerHistory, replaceHistoryRows,
    restoreTrackerMaps, storeHistoryPair } from './tracker-history.js';
import { readStoredMap } from '../lorebooks/map-store.js';
import { buildLocationPath, descendantEntryRowIds } from '../lorebooks/location-tree.js';
import { formatEntityBody, readEntryFields, splitEmbeddedCore } from '../lorebooks/entity-fields.js';
import { normalizeDungeonLabel } from '../../public/scripts/extensions/multihog/dungeon-reality.js';

const GLOBAL_SCOPE = 'global';
const CAMPAIGN_SCOPE = 'campaign';
const GLOBAL_SCOPE_ID = 'current';
const RECEIPT_LIMIT = 1_000;
const RECEIPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const EVENT_LIMIT = 2_000;
const MAX_COMPONENT_BYTES = 16 * 1024 * 1024;
const FULL_GENERATION_RUN_LIMIT = 128;
const FULL_GENERATION_HISTORY_BYTES = 16 * 1024 * 1024;
const GENERATION_RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const GENERATION_MAINTENANCE_BATCH = 64;
const MAX_UTILITY_REQUEST_BYTES = 2 * 1024 * 1024;
const MAX_UTILITY_RUNS = 1_000;
const UTILITY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const RETRY_DELAYS_MS = Object.freeze([1_000, 5_000, 30_000]);
const NON_RETRYABLE_GENERATION_ERRORS = new Set(['PROVIDER_SECRET_MISSING', 'NARRATOR_OUTPUT_LIMIT', 'WORLD_SKELETON_SOURCE_REQUIRED']);
const RECOVERY_TABLES = Object.freeze([
    'multihog_image_media',
    'multihog_evolution_history',
    'multihog_components', 'multihog_mutation_receipts', 'multihog_lifecycle_events',
    'multihog_variant_effect_blobs', 'multihog_variant_effect_sets',
    'campaign_history', 'campaign_redo', 'history_blobs', 'user_commit_ledger',
]);

function serialize(value) {
    return JSON.stringify(value ?? null);
}

function checksum(value) {
    return crypto.createHash('sha256').update(typeof value === 'string' ? value : serialize(value)).digest('hex');
}

function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function parse(value, fallback = null) {
    try { return JSON.parse(value); } catch { return fallback; }
}

function profileRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        name: row.name,
        provider: row.provider,
        config: parse(row.config_json, {}),
        secretRefs: parse(row.secret_refs_json, {}),
        revision: Number(row.revision),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}

function utilityRow(row) {
    if (!row) return null;
    return {
        id: row.id,
        callerId: row.caller_id,
        purpose: row.purpose,
        scope: row.scope_type,
        scopeId: row.scope_id,
        chatId: row.chat_id,
        status: row.status,
        profile: parse(row.profile_snapshot_json, {}),
        messages: parse(row.messages_json, []),
        tools: parse(row.tools_json, []),
        policy: parse(row.policy_json, {}),
        inputRevisions: parse(row.input_revisions_json, {}),
        output: parse(row.output_json, null),
        attempts: Number(row.attempt_count),
        nextAttemptAt: row.next_attempt_at == null ? null : Number(row.next_attempt_at),
        error: parse(row.error_json, null),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        completedAt: row.completed_at == null ? null : Number(row.completed_at),
    };
}

function validateUtilityPayload(messages, tools, policy) {
    if (!Array.isArray(messages) || !messages.length || messages.length > 128
        || messages.some(message => !message || typeof message !== 'object' || Array.isArray(message)
            || !['system', 'user', 'assistant', 'tool'].includes(String(message.role || ''))
            || (message.content != null && typeof message.content !== 'string'))) {
        throw new MultihogStateError('Utility generation requires valid role/content messages.',
            'INVALID_UTILITY_MESSAGES', 400);
    }
    if (!Array.isArray(tools) || tools.length > 64 || !policy || typeof policy !== 'object' || Array.isArray(policy)) {
        throw new MultihogStateError('Utility generation tools or policy are invalid.', 'INVALID_UTILITY_POLICY', 400);
    }
    if (policy.structuredOutput != null
        && !['none', 'prefer', 'required'].includes(String(policy.structuredOutput))) {
        throw new MultihogStateError('structuredOutput must be none, prefer, or required.',
            'INVALID_UTILITY_POLICY', 400);
    }
    if ((policy.macroExpansion != null && policy.macroExpansion !== 'literal')
        || (policy.outputCleanup != null && !['none', 'template-persona'].includes(policy.outputCleanup))
        || (policy.templatePersonaNames != null && (!Array.isArray(policy.templatePersonaNames)
            || policy.templatePersonaNames.length > 16
            || policy.templatePersonaNames.some(name => typeof name !== 'string' || name.length > 128)))
        || (policy.templatePersonaNames?.length && policy.outputCleanup !== 'template-persona')) {
        throw new MultihogStateError('Utility macro and output cleanup policy is invalid.',
            'INVALID_UTILITY_POLICY', 400);
    }
    const bytes = Buffer.byteLength(serialize({ messages, tools, policy }));
    if (bytes > MAX_UTILITY_REQUEST_BYTES) {
        throw new MultihogStateError('Utility generation input is limited to 2 MB.', 'UTILITY_REQUEST_TOO_LARGE', 413);
    }
}

function invalidSecretReferencePaths(secretRefs) {
    const knownKeys = new Set(Object.values(SECRET_KEYS).filter(key => key !== SECRET_KEYS._MIGRATED));
    const invalid = [];
    for (const [name, reference] of Object.entries(secretRefs)) {
        const key = typeof reference === 'string' ? reference : reference?.key;
        const id = typeof reference === 'object' && reference ? reference.id : null;
        if (!knownKeys.has(key) || (id != null && (typeof id !== 'string' || id.length > 128))
            || (typeof reference === 'object' && Object.keys(reference).some(field => !['key', 'id'].includes(field)))) invalid.push(name);
    }
    return invalid;
}

function componentRow(row) {
    if (!row) return null;
    let value;
    try {
        if (checksum(row.payload) !== row.checksum) throw new Error('checksum mismatch');
        value = JSON.parse(row.payload);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid object');
    } catch {
        throw new MultihogStateError('The stored component failed payload verification. This component cannot be written; use database recovery.',
            'COMPONENT_CORRUPT', 503, { component: row.component_name, scopeId: row.scope_id });
    }
    return {
        scope: row.scope_type,
        scopeId: row.scope_id,
        component: row.component_name,
        revision: Number(row.revision),
        value,
        checksum: row.checksum,
        mutationId: row.mutation_id,
        updatedAt: Number(row.updated_at),
    };
}

function validComponent(scope, component) {
    if (scope === GLOBAL_SCOPE) return component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG;
    return scope === CAMPAIGN_SCOPE && Object.values(MULTIHOG_COMPONENTS)
        .filter(value => value !== MULTIHOG_COMPONENTS.GLOBAL_CONFIG).includes(component);
}

function pathParts(value) {
    const parts = Array.isArray(value) ? value : String(value || '').split('.').filter(Boolean);
    if (!parts.length || parts.some(part => typeof part !== 'string' || !part || ['__proto__', 'prototype', 'constructor'].includes(part))) {
        throw new MultihogStateError('A safe component path is required.', 'INVALID_COMPONENT_PATH', 400);
    }
    return parts;
}

function getPath(target, parts) {
    return parts.reduce((value, key) => value?.[key], target);
}

function setPath(target, parts, value) {
    let cursor = target;
    for (const key of parts.slice(0, -1)) {
        if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) cursor[key] = {};
        cursor = cursor[key];
    }
    cursor[parts.at(-1)] = clone(value);
}

function deletePath(target, parts) {
    let cursor = target;
    for (const key of parts.slice(0, -1)) {
        if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) return;
        cursor = cursor[key];
    }
    delete cursor[parts.at(-1)];
}

function applyOperations(current, operations) {
    const value = clone(current || {});
    for (const operation of operations) {
        if (!operation || typeof operation !== 'object') {
            throw new MultihogStateError('Every component operation must be an object.', 'INVALID_OPERATION', 400);
        }
        const parts = pathParts(operation.path);
        if (operation.type === 'set') {
            setPath(value, parts, operation.value);
            continue;
        }
        if (operation.type === 'delete') {
            deletePath(value, parts);
            continue;
        }
        if (operation.type === 'collection.append') {
            const existing = getPath(value, parts);
            const items = Array.isArray(existing) ? existing.slice() : [];
            items.push(clone(operation.value));
            const maxItems = Number(operation.maxItems);
            if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 1_000) {
                throw new MultihogStateError('collection.append requires maxItems between 1 and 1000.', 'INVALID_COLLECTION_LIMIT', 400);
            }
            setPath(value, parts, items.slice(-maxItems));
            continue;
        }
        throw new MultihogStateError(`Unsupported component operation: ${operation.type}`, 'INVALID_OPERATION', 400);
    }
    return value;
}

export class MultihogRepository {
    constructor(userRoot, options = {}) {
        this.userRoot = userRoot;
        this.testHooks = options.testHooks || {};
        this.memoHistoryRetentionBytes = options.memoHistoryRetentionBytes ?? HISTORY_RETENTION_BYTES;
        if (!Number.isSafeInteger(this.memoHistoryRetentionBytes) || this.memoHistoryRetentionBytes < 0
            || this.memoHistoryRetentionBytes > HISTORY_RETENTION_BYTES) throw new RangeError('Invalid memo history quota.');
        this.databasePath = options.databasePath || userStateDatabasePath(userRoot);
        this.database = new DatabaseSync(this.databasePath, {
            allowExtension: false,
            enableForeignKeyConstraints: true,
            timeout: 5000,
        });
        try {
            this.database.enableDefensive(true);
            this.database.exec('PRAGMA auto_vacuum = INCREMENTAL');
            this.database.exec('PRAGMA journal_mode = WAL');
            this.database.exec('PRAGMA synchronous = FULL');
            this.database.exec('PRAGMA foreign_keys = ON');
            this.database.exec('PRAGMA busy_timeout = 5000');
            this.database.exec('PRAGMA wal_autocheckpoint = 256');
            this.database.exec('PRAGMA journal_size_limit = 33554432');
            ensureMultihogSchema(this.database);
            this.assertHealthy();
            this.images = new ImageJobRepository(this);
        } catch (error) {
            try { this.database.close(); } catch { /* already closed */ }
            throw error;
        }
    }

    close() {
        this.database.close();
    }

    assertHealthy() {
        const failures = userStateQuickCheckFailures(this.database);
        if (failures.length) throw new MultihogStateError(`SQLite quick_check failed: ${serialize(failures)}`, 'DATABASE_CORRUPT', 503);
    }

    #assertTarget(scope, scopeId, component, { includeRecycled = false } = {}) {
        if (!validComponent(scope, component)) {
            throw new MultihogStateError('Invalid Multihog component target.', 'INVALID_COMPONENT', 400);
        }
        if (scope === GLOBAL_SCOPE && scopeId !== GLOBAL_SCOPE_ID) {
            throw new MultihogStateError('Global state must use the current scope.', 'INVALID_SCOPE', 400);
        }
        if (scope === CAMPAIGN_SCOPE) {
            if (!scopeId) throw new MultihogStateError('chatId is required.', 'CHAT_ID_REQUIRED', 400);
            const chat = this.database.prepare('SELECT deleted_at FROM chats WHERE id = ?').get(scopeId);
            if (!chat || (!includeRecycled && chat.deleted_at !== null)) throw new MultihogStateError('Chat not found.', 'CHAT_NOT_FOUND', 404);
        }
    }

    getComponent(scope, scopeId, component) {
        const stored = this.getStoredComponent(scope, scopeId, component);
        return this.#componentView(stored);
    }

    #componentView(stored) {
        let value = stripRetiredConnections(stored.value);
        if (stored.component === MULTIHOG_COMPONENTS.VISUAL) {
            if (['customPortraits', 'customLocationImages'].some(field => Object.keys(value[field] || {}).length)) {
                throw new MultihogStateError('Visual references require verified conversion before this runtime can write them.',
                    'VISUAL_REFERENCE_CONVERSION_REQUIRED', 503);
            }
            const display = projectVisualReferences(this.database, stored.scopeId, value.visualReferences || {});
            value = { ...value, customPortraits: display.customPortraits, customLocationImages: display.customLocationImages,
                visualReferencesByEntryId: display.byEntryId, visualReferencesByActorId: display.byActorId, visualReferencesBySubjectId: display.bySubjectId };
        }
        return { ...stored, value, checksum: checksum(value) };
    }

    /** Canonical payload for transactions/effects, never a generated display view. */
    getStoredComponent(scope, scopeId, component) {
        this.#assertTarget(scope, scopeId, component);
        return componentRow(this.database.prepare(`SELECT * FROM multihog_components
            WHERE scope_type = ? AND scope_id = ? AND component_name = ?`).get(scope, scopeId, component)) || {
            scope, scopeId, component, revision: 0, value: {}, checksum: checksum('{}'), mutationId: null, updatedAt: 0,
        };
    }

    // Shared catalog changes must also reconcile references in chats that can be restored.
    #otherCampaignConfigs(chatId) {
        return this.database.prepare(`SELECT component.*, chat.deleted_at FROM multihog_components component
            JOIN chats chat ON chat.id = component.scope_id
            WHERE component.scope_type = 'campaign' AND component.component_name = 'campaign-config' AND component.scope_id <> ?`).all(chatId);
    }

    bootstrap(chatId = '') {
        const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
        const campaign = {};
        if (chatId) {
            for (const component of Object.values(MULTIHOG_COMPONENTS)) {
                if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG) continue;
                campaign[component] = this.getComponent(CAMPAIGN_SCOPE, chatId, component);
            }
        }
        return {
            global,
            generationProfiles: this.listGenerationProfiles(),
            campaign,
            history: chatId ? this.#campaignHistory(chatId) : { memoHistory: [], dungeonMapHistory: [] },
            chatId: chatId || null,
            schemaVersion: 1,
            eventCursor: this.eventCursor(),
            summary: {
                campaignCount: Number(this.database.prepare(`SELECT count(DISTINCT scope_id) AS count
                    FROM multihog_components WHERE scope_type = 'campaign'`).get().count),
            },
        };
    }

    #campaignHistory(chatId) {
        const rows = this.database.prepare(`SELECT h.memo_checksum, h.map_checksum,
            memo.compressed_payload AS memo_payload, memo.raw_bytes AS memo_bytes,
            map.compressed_payload AS map_payload, map.raw_bytes AS map_bytes
            FROM campaign_history h
            LEFT JOIN history_blobs memo ON memo.checksum = h.memo_checksum
            LEFT JOIN history_blobs map ON map.checksum = h.map_checksum
            WHERE h.campaign_key = ? ORDER BY h.position`).all(chatId);
        return {
            memoHistory: rows.map(row => memoHistoryText(this.#readHistoryBlob(row.memo_payload, row.memo_bytes, row.memo_checksum))),
            dungeonMapHistory: rows.map(row => row.map_checksum
                ? this.#readHistoryBlob(row.map_payload, row.map_bytes, row.map_checksum) : null),
        };
    }

    #readHistoryBlob(compressed, rawBytes, expectedChecksum) {
        return readHistoryBlob(compressed, rawBytes, expectedChecksum);
    }

    #recordMemoHistoryWithinTransaction(chatId, priorMemo, now) {
        return recordTrackerHistory(this.database, chatId, priorMemo, now, this.memoHistoryRetentionBytes);
    }

    listTrackerHistory(chatId) {
        const tracker = this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.TRACKER);
        const undo = historyRows(this.database, chatId);
        const redo = historyRows(this.database, chatId, true);
        return { chatId, revision: tracker.revision, history: this.#campaignHistory(chatId), redoCount: redo.length,
            token: historyChecksum({ chatId, revision: tracker.revision, undo, redo, maps: captureTrackerMaps(this.database, chatId) }) };
    }

    changeTrackerHistory({ chatId, expectedRevision, mutationId, token, action, index = 0 }) {
        if (!mutationId || !token || !Number.isInteger(expectedRevision) || expectedRevision < 0
            || !['undo', 'redo', 'clear'].includes(action) || !Number.isInteger(index) || index < 0 || index >= 10) {
            throw new MultihogStateError('History token, revision, mutationId and a valid action are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId,
            request: { action: `tracker-history-${action}`, chatId, expectedRevision, token, index }, apply: () => {
                const current = this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.TRACKER);
                if (current.revision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, current.revision);
                this.#assertCampaignIdle(chatId);
                if (this.listTrackerHistory(chatId).token !== token) {
                    throw new MultihogStateError('Tracker history or map state changed. Reload before restoring.', 'HISTORY_CONFLICT', 409);
                }
                const now = Date.now();
                if (action === 'clear') {
                    this.#clearCampaignHistory(chatId);
                    recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId, mutationId,
                        componentRevisions: { tracker: current.revision }, payload: { historyChanged: true }, now });
                    return { chatId, revision: current.revision, loreChanged: false };
                }
                const redo = action === 'redo';
                const rows = historyRows(this.database, chatId, redo);
                const target = rows[index];
                if (!target) throw new MultihogStateError('Tracker history step no longer exists.', 'HISTORY_NOT_FOUND', 404);
                const read = hash => {
                    const row = this.database.prepare('SELECT compressed_payload, raw_bytes FROM history_blobs WHERE checksum = ?').get(hash);
                    return this.#readHistoryBlob(row?.compressed_payload, row?.raw_bytes, hash);
                };
                const restored = decodeMemoHistory(read(target.memo_checksum));
                const memo = restored.memo;
                const maps = read(target.map_checksum);
                const live = storeHistoryPair(this.database, memoHistoryValue(current.value), captureTrackerMaps(this.database, chatId), now);
                const result = restoreTrackerMaps(this.database, chatId, maps, now);
                replaceHistoryRows(this.database, chatId, rows.slice(index + 1), redo);
                replaceHistoryRows(this.database, chatId,
                    [...rows.slice(0, index).reverse(), live, ...historyRows(this.database, chatId, !redo)], !redo);
                pruneHistoryWithinTransaction(this.database, this.memoHistoryRetentionBytes);
                const value = { ...current.value, currentMemo: memo, memoActorBindings: restored.memoActorBindings,
                    combatDefeatedUi: restored.combatDefeatedUi, quests: restored.quests, lastDelta: '' };
                delete value.historyIndex;
                if (!Object.keys(restored.memoActorBindings).length) delete value.memoActorBindings;
                if (!restored.combatDefeatedUi.length) delete value.combatDefeatedUi;
                const revision = current.revision + 1;
                this.database.prepare(`UPDATE multihog_components SET payload = ?, checksum = ?, revision = ?, mutation_id = ?, updated_at = ?
                    WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'tracker'`)
                    .run(serialize(value), checksum(value), revision, mutationId, now, chatId);
                recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId, mutationId,
                    componentRevisions: { tracker: revision }, payload: { historyChanged: true }, now });
                if (result.loreChanged) recordLifecycleEvent(this.database, { type: 'lore:changed', chatId, mutationId,
                    payload: { scopeId: result.scopeId, affectedIds: result.affectedIds, action: `tracker-history-${action}` }, now });
                return { chatId, revision, value, ...result };
            } });
    }

    listEvolutionHistory(chatId) {
        return { chatId, history: listEvolutionHistory(this.database, chatId),
            expectedRevisions: Object.fromEntries(EVOLUTION_SANDBOX_COMPONENTS.map(component =>
                [component, this.getComponent(CAMPAIGN_SCOPE, chatId, component).revision])) };
    }

    changeEvolutionHistory({ chatId, id, token, action, expectedRevisions, mutationId }, lore) {
        if (!['undo', 'redo', 'clear'].includes(action) || !mutationId || !expectedRevisions
            || EVOLUTION_SANDBOX_COMPONENTS.some(component => !Number.isInteger(expectedRevisions[component]) || expectedRevisions[component] < 0)) {
            throw new MultihogStateError('Evolution history revisions and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const result = commitGenerationMutation(this, { mutationId,
            request: { action: `evolution-history-${action}`, chatId, id, token, expectedRevisions }, apply: () => {
                this.#assertCampaignIdle(chatId);
                if (!this.database.prepare('SELECT 1 FROM chats WHERE id = ? AND deleted_at IS NULL').get(String(chatId || ''))) {
                    throw new MultihogStateError('Load an existing campaign before restoring history.', 'CHAT_NOT_FOUND', 404);
                }
                for (const component of EVOLUTION_SANDBOX_COMPONENTS) {
                    const actual = this.getComponent(CAMPAIGN_SCOPE, chatId, component).revision;
                    if (actual !== expectedRevisions[component]) throw new MultihogRevisionConflictError(expectedRevisions[component], actual);
                }
                if (action === 'clear') {
                    this.database.prepare('DELETE FROM multihog_evolution_history WHERE chat_id = ?').run(chatId);
                    recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId, mutationId,
                        payload: { evolutionHistoryChanged: true, action }, now: Date.now() });
                    return { ok: true, chatId, affectedIds: [] };
                }
                const prepared = prepareEvolutionHistory(this, { chatId, id, token, action });
                if (prepared.variantId && !isSelectedVariantForChat(this.database, prepared.variantId, chatId)) {
                    throw new MultihogStateError('The pass belongs to a different selected reply.', 'HISTORY_CONFLICT', 409);
                }
                const now = Date.now();
                const loreResult = prepared.operations.length ? lore.withTransaction(this.database, view => view.commitEntries({
                    scopeId: prepared.scopeId, operations: prepared.operations, expectedBookRevisions: prepared.expectedBookRevisions,
                    expectedScopeRevision: view.getScopeState(prepared.scopeId).revision, mutationId: `evolution-history:${mutationId}`, chatId,
                    variantId: prepared.variantId,
                })) : null;
                const componentRevisions = {};
                for (const write of prepared.writes) componentRevisions[write.component] = this.#applyComponentWrite({
                    scope: CAMPAIGN_SCOPE, scopeId: chatId, ...write, mutationId: `evolution-history:${mutationId}:${write.component}`,
                    variantId: prepared.variantId,
                }, now).revision;
                this.database.prepare('UPDATE multihog_evolution_history SET undone = ? WHERE id = ? AND chat_id = ?')
                    .run(action === 'undo' ? 1 : 0, id, chatId);
                recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId, mutationId,
                    componentRevisions, payload: { evolutionHistoryChanged: true, action }, now });
                return { ok: true, chatId, id, undone: action === 'undo', componentRevisions, affectedIds: loreResult?.affectedIds || [] };
            } });
        if (result.affectedIds.length) lore.reconcileProjections();
        return result;
    }

    inspectManualMap(request) { return inspectEditableMap(this, request); }

    inspectEvolutionSites(request) { return inspectEvolutionSitePreferences(this, request); }

    inspectSkeletonSources(request) { return inspectSkeletonSources(this, request); }
    commitSkeletonSources(request) {
        const input = validateSkeletonSourceIntent(request);
        return commitGenerationMutation(this, { mutationId: input.mutationId, request: { action: 'skeleton-sources', ...input }, apply: () => {
            this.#assertCampaignIdle(input.chatId);
            const write = prepareSkeletonSourceIntent(this, input);
            this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: input.chatId, ...write, mutationId: input.mutationId }, Date.now());
            const { books: _books, ...inspection } = inspectSkeletonSources(this, { chatId: input.chatId });
            return { ok: true, chatId: input.chatId, mutationId: input.mutationId, inspection };
        } });
    }

    commitEvolutionSitePreferences(request) {
        const input = validateEvolutionSiteIntent(request);
        return commitGenerationMutation(this, { mutationId: input.mutationId,
            request: { action: 'evolution-site-preferences', ...input }, apply: () => {
                this.#assertCampaignIdle(input.chatId);
                const writes = prepareEvolutionSiteIntent(this, input), componentRevisions = {};
                for (const write of writes) {
                    const changed = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: input.chatId,
                        ...write, mutationId: `${input.mutationId}:${write.component}` }, Date.now());
                    componentRevisions[write.component] = changed.revision;
                }
                return { ok: true, chatId: input.chatId, mutationId: input.mutationId, componentRevisions,
                    inspection: inspectEvolutionSitePreferences(this, { chatId: input.chatId }) };
            } });
    }
    readCampaignMaps(request) { return readCampaignMaps(this, request); }
    readPresentSceneNpcs(request) { return readPresentSceneNpcs(this, request); }

    inspectSkeletonCreation(request, lore) { return inspectSkeletonCreation(this, lore, request); }

    commitSkeletonCreation(request, lore) {
        const input = validateSkeletonCreation(request);
        const { chatId, mutationId } = input;
        const result = commitGenerationMutation(this, { mutationId, request: { ...input, domain: 'skeleton-create' }, apply: () => {
            this.#assertCampaignIdle(chatId);
            return lore.withTransaction(this.database, view => {
                const target = inspectSkeletonCreation(this, view, input);
                if (target.revision !== input.revision) {
                    throw new MultihogStateError('Skeleton changed after inspection. Reload the editor.', 'REVISION_CONFLICT', 409);
                }
                const written = view.commitEntries({ chatId, scopeId: target.scopeId,
                    mutationId: `skeleton-create:${mutationId}`, operations: [createSkeletonOperation(target.book, input)],
                    expectedScopeRevision: target.scopeRevision, expectedBookRevisions: { [target.book]: target.bookRevision } });
                return { ok: true, chatId, scopeId: target.scopeId, mutationId, entryId: written.created[0].id };
            });
        } });
        lore.reconcileProjections();
        return result;
    }

    commitLoreEntryIntent(request, lore) {
        const input = validateLoreEntryIntent(request);
        const result = commitGenerationMutation(this, { mutationId: input.mutationId,
            request: { ...input, domain: 'lore-entry-intent' }, apply: () => {
                if (!this.database.prepare('SELECT 1 FROM chats WHERE id = ? AND deleted_at IS NULL').get(input.chatId)) {
                    throw new MultihogStateError('The campaign is unavailable.', 'CHAT_NOT_FOUND', 404);
                }
                this.#assertCampaignIdle(input.chatId);
                return applyLoreEntryIntent(this, lore, input);
            } });
        lore.reconcileProjections();
        return { ...result, projection: lore.getStatus() };
    }

    commitEvolutionSandbox({ chatId, expectedRevisions, mutationId, command, siteId, expectedBookRevision }, lore) {
        if (!mutationId || !expectedRevisions || EVOLUTION_SANDBOX_COMPONENTS.some(component =>
            !Number.isInteger(expectedRevisions[component]) || expectedRevisions[component] < 0)) {
            throw new MultihogStateError('Campaign component revisions and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const result = commitGenerationMutation(this, { mutationId,
            request: { action: 'evolution-sandbox', chatId, expectedRevisions, command, siteId, expectedBookRevision }, apply: () => {
                if (!this.database.prepare('SELECT 1 FROM chats WHERE id = ? AND deleted_at IS NULL').get(String(chatId || ''))) {
                    throw new MultihogStateError('Load an existing campaign before editing.', 'CHAT_NOT_FOUND', 404);
                }
                this.#assertCampaignIdle(chatId);
                for (const component of EVOLUTION_SANDBOX_COMPONENTS) {
                    const actual = this.getComponent(CAMPAIGN_SCOPE, chatId, component).revision;
                    if (actual !== expectedRevisions[component]) throw new MultihogRevisionConflictError(expectedRevisions[component], actual);
                }
                const prepared = prepareEvolutionSandbox(this, lore, { chatId, command, siteId, expectedBookRevision });
                const now = Date.now();
                const componentRevisions = {};
                let loreResult;
                if (prepared.loreWrite) loreResult = lore.withTransaction(this.database, view => view.commitEntries({
                    ...prepared.loreWrite, mutationId: `sandbox-lore:${mutationId}`, chatId,
                }));
                for (const write of prepared.componentWrites) {
                    const changed = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId,
                        ...write, mutationId: `sandbox:${mutationId}:${write.component}` }, now);
                    componentRevisions[write.component] = changed.revision;
                }
                return { ok: true, chatId, mutationId, ...prepared.result, componentRevisions,
                    affectedIds: loreResult?.affectedIds || [], undoAvailable: loreResult?.undoAvailable || false };
            } });
        if (result.affectedIds.length) lore.reconcileProjections();
        return result;
    }

    createNpcEntry({ chatId, expectedChatRevision, destination, draft, mutationId }, lore) {
        if (!mutationId || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 1 || !destination
            || !['scopeRevision', 'campaignRevision', 'trackerRevision', 'globalRevision'].every(key =>
                Number.isSafeInteger(destination[key]) && destination[key] >= 0)
            || !destination.book || !Number.isSafeInteger(destination.book.revision) || destination.book.revision < 0) {
            throw new MultihogStateError('An inspected revisioned NPC destination is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const npc = validateNpcDraft(draft);
        return commitGenerationMutation(this, { mutationId, request: { action: 'npc-create', chatId, expectedChatRevision, destination, draft: npc }, apply: () => {
            this.#assertCampaignIdle(chatId);
            const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId);
            if (!chat || Number(chat.revision) !== expectedChatRevision) throw new MultihogStateError('The loaded chat changed.', 'REVISION_CONFLICT', 409);
            const current = inspectNpcDestination(this.database, chatId, destination.book.id === null
                ? { newBookName: destination.book.name } : { bookId: destination.book.id });
            if (['scopeId', 'scopeRevision', 'campaignRevision', 'trackerRevision', 'globalRevision'].some(key => current[key] !== destination[key])
                || current.book.revision !== destination.book.revision) throw new MultihogStateError('NPC creation context changed. Reopen the creator.', 'REVISION_CONFLICT', 409);
            const duplicate = this.database.prepare(`SELECT e.public_id FROM entries e JOIN scope_books s ON s.lorebook_id = e.lorebook_id
                WHERE s.scope_id = ? AND e.category = 'NPC' AND e.normalized_label = ?`).get(current.scopeId, npc.name.normalize('NFKC').toLocaleLowerCase());
            if (duplicate) throw new MultihogStateError('An NPC with this name already exists in the campaign.', 'NPC_ALREADY_EXISTS', 409);
            const split = splitEmbeddedCore(npc.content);
            const scope = lore.getScopeState(current.scopeId);
            const result = lore.withTransaction(this.database, view => view.commitEntries({ scopeId: current.scopeId, chatId,
                mutationId: `npc-create:${mutationId}`, expectedScopeRevision: current.scopeRevision,
                expectedBookRevisions: current.book.id === null ? {} : { [current.book.name]: current.book.revision },
                operations: [{ op: 'create', book: current.book.name, category: 'NPC', label: npc.name,
                    ...(npc.fields?.length ? { fields: npc.fields } : split.hasCore ? { fields: split.fields } : {}),
                    content: split.hasCore ? split.content : npc.content, keys: npc.keywords }],
                scopeState: { ...scope.value, activeRouterKeys: [...(scope.value.activeRouterKeys || []), '$created:0'] } }));
            const id = result.created[0].id;
            const tracker = this.getComponent(CAMPAIGN_SCOPE, chatId, 'tracker');
            const changed = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId, component: 'tracker',
                expectedRevision: current.trackerRevision, mutationId: `npc-create:${mutationId}:tracker`,
                operations: [{ type: 'set', path: 'npcRelationshipValues', value: { ...(tracker.value.npcRelationshipValues || {}),
                    [id]: { friendship: 0, affection: 0 } } }] }, Date.now());
            return { ok: true, chatId, entryId: id, affectedIds: result.affectedIds, componentRevisions: { tracker: changed.revision },
                scopeRevision: result.scopeState.revision, undoAvailable: result.undoAvailable, projection: 'dirty' };
        } });
    }

    inspectWorldHistory(input, lore) {
        return inspectWorldHistory(this, lore, input);
    }

    purgeWorldHistory({ chatId, inspection, mutationId, confirmation }, lore) {
        if (!mutationId || !inspection?.token || inspection.chatId !== chatId || confirmation !== 'PURGE_WORLD_HISTORY') {
            throw new MultihogStateError('An inspected revision contract and explicit purge confirmation are required.',
                'REVISION_CONTRACT_REQUIRED', 428);
        }
        const { token, ...snapshot } = inspection;
        if (worldHistoryToken(snapshot) !== token) throw new MultihogStateError(
            'The World History inspection was changed. Inspect again before purging.', 'INVALID_WORLD_HISTORY_REQUEST', 400);
        const result = commitGenerationMutation(this, { mutationId,
            request: { action: 'world-history-purge', chatId, inspection, confirmation }, apply: () => {
                this.#assertCampaignIdle(chatId);
                const current = inspectWorldHistory(this, lore, { chatId, includeSkeleton: inspection.includeSkeleton,
                    skeletonOnly: inspection.skeletonOnly });
                if (current.token !== token) throw new MultihogStateError(
                    'World History changed after inspection. Review the current entries before purging.', 'REVISION_CONFLICT', 409);
                const prepared = prepareWorldHistoryPurge(this, lore, current);
                const loreResult = lore.withTransaction(this.database, view => view.commitEntries({
                    ...prepared.loreWrite, mutationId: `world-purge:${mutationId}`, chatId,
                }));
                const componentRevisions = {};
                for (const write of prepared.componentWrites) {
                    const changed = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId,
                        ...write, mutationId: `world-purge:${mutationId}:${write.component}` }, Date.now());
                    componentRevisions[write.component] = changed.revision;
                }
                return { ok: true, chatId, scopeId: current.scopeId, worldCleared: current.worldCleared,
                    skeletonCleared: current.skeletonCleared, affectedIds: loreResult.affectedIds,
                    componentRevisions, scopeRevision: loreResult.scopeState.revision };
            } });
        lore.reconcileProjections();
        const { healthy, dirtyBooks, tombstones } = lore.getStatus();
        return { ...result, projection: { healthy, dirtyBooks, tombstones } };
    }

    clearTracker({ chatId, expectedRevision, mutationId }) {
        if (!mutationId || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
            throw new MultihogStateError('Tracker revision and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'tracker-clear', chatId, expectedRevision }, apply: () => {
            const current = this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.TRACKER);
            if (current.revision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, current.revision);
            this.#assertCampaignIdle(chatId);
            const value = { ...current.value, currentMemo: '', lastDelta: '', quests: [] };
            delete value.historyIndex;
            const payload = serialize(value);
            const revision = current.revision + 1;
            const now = Date.now();
            this.database.prepare(`INSERT INTO multihog_components
                (scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at)
                VALUES ('campaign', ?, 'tracker', ?, ?, ?, ?, ?) ON CONFLICT(scope_type, scope_id, component_name)
                DO UPDATE SET revision=excluded.revision, payload=excluded.payload, checksum=excluded.checksum,
                    mutation_id=excluded.mutation_id, updated_at=excluded.updated_at`)
                .run(chatId, revision, payload, checksum(payload), mutationId, now);
            this.#clearCampaignHistory(chatId);
            recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId, mutationId,
                componentRevisions: { tracker: revision }, payload: { action: 'tracker-clear' }, now });
            return { revision, value };
        } });
    }

    #assertCampaignIdle(chatId) {
        assertNoCompanionRun(this.database, chatId);
        if (this.database.prepare(`SELECT 1 FROM multihog_generation_runs WHERE chat_id = ?
            AND status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed') LIMIT 1`).get(chatId)
            || this.database.prepare(`SELECT 1 FROM multihog_generation_jobs WHERE chat_id = ?
                AND status NOT IN ('succeeded', 'waived', 'cancelled') LIMIT 1`).get(chatId)) {
            throw new MultihogStateError('Wait for this campaign\'s jobs to finish, or stop them, before changing its state.', 'GENERATION_IN_PROGRESS', 409);
        }
    }

    #clearCampaignHistory(chatId) {
        this.database.prepare('DELETE FROM campaign_history WHERE campaign_key = ?').run(chatId);
        this.database.prepare('DELETE FROM campaign_redo WHERE campaign_key = ?').run(chatId);
        this.database.exec(`DELETE FROM history_blobs WHERE checksum NOT IN (
            SELECT memo_checksum FROM campaign_history UNION SELECT map_checksum FROM campaign_history WHERE map_checksum IS NOT NULL
            UNION SELECT memo_checksum FROM campaign_redo UNION SELECT map_checksum FROM campaign_redo WHERE map_checksum IS NOT NULL)`);
    }

    clearCustomModules(input) {
        if (!input || Object.keys(input).some(key => !['chatId', 'expectedChatRevision', 'expectedGlobalRevision',
            'expectedCampaignRevision', 'expectedTrackerRevision', 'mutationId', 'moduleIds'].includes(key))
            || !Array.isArray(input.moduleIds) || !input.moduleIds.length || input.moduleIds.length > 1000
            || new Set(input.moduleIds).size !== input.moduleIds.length) {
            throw new MultihogStateError('An inspected module UUID list and component revisions are required.', 'INVALID_CUSTOM_MODULE_OPERATION', 400);
        }
        const { moduleIds, ...contract } = input;
        const operations = moduleIds.map(moduleId => ({ type: 'delete', moduleId }));
        validateCustomModuleOperations(operations);
        return this.#mutateGameSystem({ ...contract, moduleOperations: operations, clearMemo: true });
    }

    commitCustomModules(input) {
        if (!input || Object.keys(input).some(key => !['chatId', 'expectedChatRevision', 'expectedGlobalRevision',
            'expectedCampaignRevision', 'mutationId', 'operations'].includes(key))) {
            throw new MultihogStateError('Strict module intent revisions are required.', 'INVALID_CUSTOM_MODULE_OPERATION', 400);
        }
        const { operations, ...contract } = input;
        validateCustomModuleOperations(operations);
        return this.#mutateGameSystem({ ...contract, moduleOperations: operations });
    }

    approveCustomField(input) {
        if (!input || Object.keys(input).some(key => !['chatId', 'expectedChatRevision', 'expectedGlobalRevision',
            'expectedCampaignRevision', 'mutationId', 'field'].includes(key)) || !input.field) {
            throw new MultihogStateError('A reviewed custom field and inspected revisions are required.', 'INVALID_CUSTOM_FIELD_APPROVAL', 400);
        }
        const { field, ...contract } = input;
        return this.#mutateGameSystem({ ...contract, customField: field });
    }

    approveGameSystem(input) {
        if (Object.hasOwn(input, 'operation')) throw new MultihogStateError('Approval accepts a reviewed draft, not a management operation.', 'INVALID_GAME_SYSTEM_DRAFT', 400);
        const { draft } = input;
        validateGameSystemDraft(draft);
        return this.#mutateGameSystem(input);
    }

    manageGameSystem(input) {
        if (Object.hasOwn(input, 'draft') || Object.hasOwn(input, 'existingSystemId')) {
            throw new MultihogStateError('Management accepts only a bounded target operation.', 'INVALID_GAME_SYSTEM_ACTION', 400);
        }
        validateGameSystemAction(input.operation);
        return this.#mutateGameSystem(input);
    }

    commitMapTheme(input) {
        const allowed = ['chatId', 'expectedChatRevision', 'expectedGlobalRevision', 'expectedCampaignRevision', 'mutationId', 'operation'];
        if (!input || Object.keys(input).some(key => !allowed.includes(key))) throw new MultihogStateError('An explicit map theme intent is required.', 'INVALID_MAP_THEME', 400);
        const { chatId = '', expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, mutationId, operation } = input;
        validateMapThemeIntent(operation);
        if (!mutationId || typeof chatId !== 'string' || !Number.isSafeInteger(expectedGlobalRevision) || expectedGlobalRevision < 0
            || (chatId && [expectedChatRevision, expectedCampaignRevision].some(value => !Number.isSafeInteger(value) || value < 0))) {
            throw new MultihogStateError('Reviewed revisions and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'map-theme', ...input }, apply: () => {
            const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
            if (chatId) {
                const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId);
                if (!chat) throw new MultihogStateError('The reviewed chat no longer exists.', 'CHAT_NOT_FOUND', 404);
                if (Number(chat.revision) !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, Number(chat.revision));
                const campaign = this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
                if (campaign.revision !== expectedCampaignRevision) throw new MultihogRevisionConflictError(expectedCampaignRevision, campaign.revision);
            }
            const prepared = prepareMapThemeIntent(global.value, operation);
            const revision = prepared.operations.length ? this.#applyComponentWrite({ scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID,
                component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG, expectedRevision: global.revision, mutationId, operations: prepared.operations }, Date.now()).revision : global.revision;
            return { ok: true, chatId, type: operation.type, presetId: prepared.presetId, ...(prepared.name ? { name: prepared.name } : {}),
                revisions: { 'global-config': revision, ...(chatId ? { 'campaign-config': expectedCampaignRevision } : {}) } };
        } });
    }

    commitCyoaConfiguration(input) {
        const allowed = ['chatId', 'expectedChatRevision', 'expectedGlobalRevision', 'expectedCampaignRevision', 'mutationId', 'operation'];
        if (!input || Object.keys(input).some(key => !allowed.includes(key))) throw new MultihogStateError('An explicit CYOA intent is required.', 'INVALID_CYOA_CONFIGURATION', 400);
        const { chatId, expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, mutationId, operation } = input;
        validateCyoaIntent(operation);
        const expected = chatId ? [expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision] : [expectedGlobalRevision];
        if (typeof chatId !== 'string' || (chatId && !/^[0-9a-f-]{36}$/i.test(chatId)) || !mutationId
            || (!chatId && (expectedChatRevision !== undefined || expectedCampaignRevision !== undefined))
            || expected.some(value => !Number.isSafeInteger(value) || value < 0)) {
            throw new MultihogStateError('Reviewed chat/global/campaign revisions and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'cyoa-configuration', ...input }, apply: () => {
            if (!chatId) {
                const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
                if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
                const prepared = prepareCyoaIntent(global.value, global.value.narratorDefaults || {}, operation);
                const operations = [...prepared.globalOperations, ...prepared.campaignOperations.map(op => ({
                    ...op, path: ['narratorDefaults', ...op.path],
                }))];
                const revision = operations.length ? this.#applyComponentWrite({
                    scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID, component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
                    expectedRevision: global.revision, mutationId, operations,
                }, Date.now()).revision : global.revision;
                return { ok: true, chatId, chatRevision: 0, revisions: { 'global-config': revision },
                    type: operation.type, ...(prepared.name ? { name: prepared.name } : {}) };
            }
            const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId);
            if (!chat) throw new MultihogStateError('The campaign no longer exists.', 'CHAT_NOT_FOUND', 404);
            if (Number(chat.revision) !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, Number(chat.revision));
            const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            const campaign = this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
            if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
            if (campaign.revision !== expectedCampaignRevision) throw new MultihogRevisionConflictError(expectedCampaignRevision, campaign.revision);
            this.#assertCampaignIdle(chatId);
            const prepared = prepareCyoaIntent(global.value, campaign.value, operation), revisions = {};
            for (const [scope, scopeId, component, current, operations] of [
                [GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG, global, prepared.globalOperations],
                [CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, campaign, prepared.campaignOperations],
            ]) revisions[component] = operations.length ? this.#applyComponentWrite({ scope, scopeId, component,
                expectedRevision: current.revision, mutationId, operations }, Date.now()).revision : current.revision;
            return { ok: true, chatId, chatRevision: Number(chat.revision), revisions, type: operation.type, ...(prepared.name ? { name: prepared.name } : {}) };
        } });
    }

    commitControlRoom(input) {
        validateControlRoomOperations(input.operations);
        if (Object.hasOwn(input, 'draft') || Object.hasOwn(input, 'operation') || Object.hasOwn(input, 'existingSystemId')) {
            throw new MultihogStateError('Control Room accepts only typed section operations.', 'INVALID_CONTROL_ROOM_OPERATION', 400);
        }
        const { operations, ...contract } = input;
        return this.#mutateGameSystem({ ...contract, controlOperations: operations });
    }

    #mutateGameSystem({ chatId = '', expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, existingSystemId = null, draft, operation, controlOperations, customField, moduleOperations, clearMemo = false, expectedTrackerRevision, mutationId }) {
        if (!mutationId || typeof chatId !== 'string' || (chatId && !/^[0-9a-f-]{36}$/i.test(chatId))
            || !Number.isSafeInteger(expectedGlobalRevision) || expectedGlobalRevision < 0
            || (chatId && (!Number.isSafeInteger(expectedCampaignRevision) || expectedCampaignRevision < 0
                || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 0))
            || (clearMemo && (!chatId || !Number.isSafeInteger(expectedTrackerRevision) || expectedTrackerRevision < 0))
            || (existingSystemId !== null && (typeof existingSystemId !== 'string' || !existingSystemId || existingSystemId.length > 160))) {
            throw new MultihogStateError('Reviewed revisions, immutable targets and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: moduleOperations ? 'custom-modules' : customField ? 'custom-field-approve' : controlOperations ? 'control-room' : operation ? 'game-system-manage' : 'game-system-approve', chatId, expectedChatRevision,
            expectedGlobalRevision, expectedCampaignRevision, existingSystemId, draft, operation, controlOperations, customField, moduleOperations,
            ...(clearMemo ? { clearMemo, expectedTrackerRevision } : {}) }, apply: () => {
            const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
            const campaign = chatId ? this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG) : null;
            if (chatId) {
                const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId);
                if (!chat) throw new MultihogStateError('The reviewed campaign no longer exists.', 'CHAT_NOT_FOUND', 404);
                if (Number(chat.revision) !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, Number(chat.revision));
                if (campaign.revision !== expectedCampaignRevision) throw new MultihogRevisionConflictError(expectedCampaignRevision, campaign.revision);
                this.#assertCampaignIdle(chatId);
            }
            const settings = resolvePromptSettings({ ...global.value, ...campaign?.value });
            const before = structuredClone(settings);
            const tracker = clearMemo ? this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.TRACKER) : null;
            if (tracker && tracker.revision !== expectedTrackerRevision) throw new MultihogRevisionConflictError(expectedTrackerRevision, tracker.revision);
            const clearedMemo = tracker ? removeCustomModuleMemoBlocks(tracker.value.currentMemo || '',
                moduleOperations.map(op => settings.customFields.find(row => row.id === op.moduleId)?.tag).filter(Boolean)) : null;
            let removed = [];
            let createdField;
            let moduleResult;
            if (moduleOperations) moduleResult = applyCustomModuleOperations(settings, moduleOperations, chatId);
            else if (customField) createdField = applyCustomFieldDraft(settings, customField, chatId);
            else if (controlOperations) {
                const file = settings.diceFunctionTool ? 'sysprompt.txt' : 'sysprompt_legacy.txt';
                const raw = fs.readFileSync(new URL(`../../public/scripts/extensions/multihog/${file}`, import.meta.url), 'utf8');
                removed = applyControlRoomOperations(settings, controlOperations, { raw, chatId });
            } else if (operation) {
                const target = applyGameSystemAction(settings, operation, { chatId });
                if (target) removed.push(target);
            } else applyGameSystemDraft(settings, draft, existingSystemId, { scope: chatId ? 'chat' : 'global' });
            const globalFields = moduleOperations ? [...CONTROL_ROOM_GLOBAL_FIELDS.filter(field => field !== 'customSysprompt'), 'displayGroups', 'categoryRenderOptions']
                : controlOperations ? CONTROL_ROOM_GLOBAL_FIELDS : CONTROL_ROOM_GLOBAL_FIELDS.filter(field => field !== 'customSysprompt');
            const campaignFields = moduleOperations ? ['setup', 'blockOrder', 'modulePageSizes']
                : controlOperations ? CONTROL_ROOM_CAMPAIGN_FIELDS : ['setup', 'blockOrder', 'syspromptSectionOrder'];
            const writes = [{ scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID, component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG, current: global, fields: globalFields },
                ...(campaign ? [{ scope: CAMPAIGN_SCOPE, scopeId: chatId, component: MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, current: campaign, fields: campaignFields }] : [])];
            const revisions = {}; const now = Date.now();
            for (const write of writes) {
                const operations = write.fields.filter(field => JSON.stringify(before[field]) !== JSON.stringify(settings[field]))
                    .flatMap(path => {
                        if (controlOperations && ['modules', 'syspromptModules'].includes(path)) {
                            const defaults = resolvePromptSettings({})[path] || {};
                            return [...new Set([...Object.keys(before[path] || {}), ...Object.keys(settings[path] || {})])]
                                .filter(key => before[path]?.[key] !== settings[path]?.[key])
                                .map(key => settings[path]?.[key] === undefined || settings[path][key] === defaults[key]
                                    ? { type: 'delete', path: `${path}.${key}` } : { type: 'set', path: `${path}.${key}`, value: settings[path][key] });
                        }
                        return [{ type: 'set', path, value: settings[path] }];
                    });
                revisions[write.component] = operations.length ? this.#applyComponentWrite({ ...write, expectedRevision: write.current.revision,
                    mutationId, operations }, now).revision : write.current.revision;
            }
            const affectedCampaigns = [];
            if (tracker) {
                revisions.tracker = clearedMemo !== (tracker.value.currentMemo || '')
                    ? this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId, component: MULTIHOG_COMPONENTS.TRACKER,
                        expectedRevision: tracker.revision, mutationId, operations: [{ type: 'set', path: 'currentMemo', value: clearedMemo }] }, now).revision
                    : tracker.revision;
            }
            if (removed.length || moduleResult?.changes.length) {
                for (const row of this.#otherCampaignConfigs(chatId)) {
                    const current = this.#componentView(componentRow(row));
                    const value = structuredClone(current.value);
                    for (const target of removed) removeGameSystemReferences(value, target);
                    if (moduleResult) remapCustomModuleReferences(value, moduleResult.changes);
                    const operations = campaignFields.filter(field => JSON.stringify(current.value[field]) !== JSON.stringify(value[field]))
                        .map(path => ({ type: 'set', path, value: value[path] }));
                    if (!operations.length) continue;
                    if (row.deleted_at === null) this.#assertCampaignIdle(row.scope_id);
                    const result = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: row.scope_id,
                        component: MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, expectedRevision: current.revision, mutationId, operations }, now, { includeRecycled: true });
                    affectedCampaigns.push({ chatId: row.scope_id, revision: result.revision });
                }
            }
            return { ok: true, chatId, revisions, affectedCampaigns, ...createdField,
                ...(moduleResult ? { created: moduleResult.created, affectedModuleIds: moduleResult.affectedModuleIds } : {}),
                ...(!controlOperations && !customField && !moduleOperations ? { systemId: operation?.systemId || existingSystemId
                || settings.gameSystems.find(item => !before.gameSystems.some(prior => prior.id === item.id))?.id } : {}) };
        } });
    }

    inspectTrackerModules({ chatId } = {}) {
        const own = !this.database.isTransaction;
        if (own) this.database.exec('BEGIN');
        try {
            if (typeof chatId !== 'string' || !/^[0-9a-f-]{36}$/i.test(chatId)) throw new MultihogStateError('An immutable chat ID is required.', 'INVALID_CHAT_ID', 400);
            const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId);
            if (!chat) throw new MultihogStateError('The campaign no longer exists.', 'CHAT_NOT_FOUND', 404);
            const global = this.getStoredComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, 'global-config');
            const campaign = this.getStoredComponent(CAMPAIGN_SCOPE, chatId, 'campaign-config');
            const scheduler = this.getStoredComponent(CAMPAIGN_SCOPE, chatId, 'scheduler');
            const result = { chatId, chatRevision: Number(chat.revision), revisions: { 'global-config': global.revision,
                'campaign-config': campaign.revision, scheduler: scheduler.revision },
            settings: trackerModulePanelSettings(global.value, campaign.value, scheduler.value) };
            if (own) this.database.exec('COMMIT'); return result;
        } catch (error) { if (own) this.database.exec('ROLLBACK'); throw error; }
    }

    commitTrackerModuleIntent(input) {
        const { chatId, expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, expectedSchedulerRevision, mutationId, operation } = input;
        try { validateTrackerModuleOperation(operation); } catch (error) { throw new MultihogStateError(error.message, 'INVALID_TRACKER_MODULE_INTENT', 400); }
        if (Object.keys(input).some(key => !['chatId', 'expectedChatRevision', 'expectedGlobalRevision', 'expectedCampaignRevision', 'expectedSchedulerRevision', 'mutationId', 'operation'].includes(key))
            || typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128
            || [expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, expectedSchedulerRevision].some(value => !Number.isSafeInteger(value) || value < 0)) {
            throw new MultihogStateError('Captured revisions and a mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'tracker-module-panel', ...input }, apply: () => {
            const before = this.inspectTrackerModules({ chatId });
            if (before.chatRevision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, before.chatRevision);
            for (const [component, revision] of Object.entries({ 'global-config': expectedGlobalRevision, 'campaign-config': expectedCampaignRevision, scheduler: expectedSchedulerRevision })) {
                if (before.revisions[component] !== revision) throw new MultihogRevisionConflictError(revision, before.revisions[component]);
            }
            this.#assertCampaignIdle(chatId);
            const operations = trackerModuleOperations(before.settings, operation);
            const stored = this.getStoredComponent(CAMPAIGN_SCOPE, chatId, 'campaign-config');
            const next = applyOperations(stored.value, operations);
            if (serialize(next) !== serialize(stored.value)) this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId,
                component: 'campaign-config', expectedRevision: stored.revision, mutationId, operations }, Date.now());
            return { ok: true, operation: clone(operation), ...this.inspectTrackerModules({ chatId }) };
        } });
    }

    inspectNpcCardPreferences({ chatId } = {}) {
        if (typeof chatId !== 'string' || !/^[0-9a-f-]{36}$/i.test(chatId)) throw new MultihogStateError('An immutable chat ID is required.', 'INVALID_CHAT_ID', 400);
        const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId);
        if (!chat) throw new MultihogStateError('The campaign no longer exists.', 'CHAT_NOT_FOUND', 404);
        const views = Object.fromEntries(['global-config', 'campaign-config', 'tracker'].map(component => [component,
            this.getComponent(component === 'global-config' ? GLOBAL_SCOPE : CAMPAIGN_SCOPE, component === 'global-config' ? GLOBAL_SCOPE_ID : chatId, component)]));
        const preferences = Object.fromEntries(NPC_CARD_FIELDS.map(key => [key, views[stateAuthorityForKey(key)].value[key] ?? NPC_CARD_DEFAULTS[key]]));
        return { chatId, chatRevision: Number(chat.revision), preferences,
            revisions: Object.fromEntries(Object.entries(views).map(([key, value]) => [key, value.revision])) };
    }

    commitNpcCardPreferences(input) {
        const { chatId, expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, expectedTrackerRevision, mutationId, values } = input;
        try { validateNpcCardChanges(values); } catch (error) { throw new MultihogStateError(error.message, 'INVALID_NPC_CARD_PREFERENCES', 400); }
        if (Object.keys(input).some(key => !['chatId', 'expectedChatRevision', 'expectedGlobalRevision', 'expectedCampaignRevision', 'expectedTrackerRevision', 'mutationId', 'values'].includes(key))
            || typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128
            || [expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, expectedTrackerRevision].some(revision => !Number.isSafeInteger(revision) || revision < 0)) {
            throw new MultihogStateError('Reviewed component revisions and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'npc-card-preferences', ...input }, apply: () => {
            const before = this.inspectNpcCardPreferences({ chatId });
            if (before.chatRevision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, before.chatRevision);
            for (const [component, expected] of Object.entries({ 'global-config': expectedGlobalRevision, 'campaign-config': expectedCampaignRevision, tracker: expectedTrackerRevision })) {
                if (before.revisions[component] !== expected) throw new MultihogRevisionConflictError(expected, before.revisions[component]);
            }
            this.#assertCampaignIdle(chatId);
            const writes = { ...values, ...(values.npcPortraits === false ? { portraitAutoGenerateNpcs: false } : {}) };
            const now = Date.now();
            for (const component of ['global-config', 'campaign-config', 'tracker']) {
                const scope = component === 'global-config' ? GLOBAL_SCOPE : CAMPAIGN_SCOPE, scopeId = component === 'global-config' ? GLOBAL_SCOPE_ID : chatId;
                const stored = this.getComponent(scope, scopeId, component);
                const baseline = key => key === 'portraitAutoGenerateNpcs' ? false : NPC_CARD_DEFAULTS[key];
                const operations = Object.entries(writes).filter(([key, value]) => stateAuthorityForKey(key) === component
                    && (component === 'tracker' ? stored.value[key] !== value : (stored.value[key] ?? baseline(key)) !== value))
                    .map(([path, value]) => component !== 'tracker' && value === baseline(path) ? { type: 'delete', path } : { type: 'set', path, value });
                if (operations.length) this.#applyComponentWrite({ scope, scopeId, component, expectedRevision: stored.revision, mutationId, operations }, now);
            }
            return { ok: true, ...this.inspectNpcCardPreferences({ chatId }) };
        } });
    }

    commitCartridge(input) {
        validateCartridgeOperation(input);
        const { chatId = '', expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, mutationId, operation } = input;
        if (typeof mutationId !== 'string' || !mutationId || typeof chatId !== 'string'
            || !Number.isSafeInteger(expectedGlobalRevision) || expectedGlobalRevision < 0
            || (chatId && (!/^[0-9a-f-]{36}$/i.test(chatId) || [expectedChatRevision, expectedCampaignRevision].some(value => !Number.isSafeInteger(value) || value < 0)))) {
            throw new MultihogStateError('Reviewed configuration revisions and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'cartridge-library', ...input }, apply: () => {
            const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
            const campaign = chatId ? this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG) : null;
            if (chatId) {
                const chat = this.database.prepare('SELECT revision FROM chats WHERE id=? AND deleted_at IS NULL').get(chatId);
                if (!chat) throw new MultihogStateError('The reviewed campaign no longer exists.', 'CHAT_NOT_FOUND', 404);
                if (Number(chat.revision) !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, Number(chat.revision));
                if (campaign.revision !== expectedCampaignRevision) throw new MultihogRevisionConflictError(expectedCampaignRevision, campaign.revision);
                this.#assertCampaignIdle(chatId);
            }
            const now = Date.now(), settings = resolvePromptSettings({ ...global.value, ...campaign?.value });
            const { library, ...result } = applyCartridgeOperation(global.value.gameCartridges, settings, operation, now);
            const committed = this.#applyComponentWrite({ scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID,
                component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG, expectedRevision: global.revision, mutationId,
                operations: [{ type: 'set', path: 'gameCartridges', value: library }] }, now);
            return { ok: true, chatId, ...result, revisions: { 'global-config': committed.revision,
                ...(campaign ? { 'campaign-config': campaign.revision } : {}) } };
        } });
    }

    inspectPromptRelease(input) { return inspectPromptRelease(this, input); }

    resetPrompts(input) {
        validatePromptReset(input);
        return commitGenerationMutation(this, { mutationId: input.mutationId, request: { action: 'prompt-reset', ...input }, apply: () => {
            if (input.chatId) this.#assertCampaignIdle(input.chatId);
            const { writes, release } = preparePromptRelease(this, { ...input, categories: [] }, { resetPreset: input.preset });
            const revisions = { ...input.expectedRevisions };
            for (const write of writes) revisions[write.component] = this.#applyComponentWrite({ ...write, mutationId: input.mutationId }, Date.now()).revision;
            return { ok: true, chatId: input.chatId, mutationId: input.mutationId, preset: input.preset, release, revisions };
        } });
    }

    commitPromptRelease(input) {
        validatePromptRelease(input);
        return commitGenerationMutation(this, { mutationId: input.mutationId, request: { action: 'prompt-release', ...input }, apply: () => {
            if (input.chatId && input.categories.length) this.#assertCampaignIdle(input.chatId);
            const { writes, release, revisions } = preparePromptRelease(this, input);
            for (const write of writes) {
                const revision = this.#applyComponentWrite({ ...write, mutationId: input.mutationId }, Date.now()).revision;
                revisions[write.component] = revision;
                if (!input.categories.length && write.component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG) {
                    this.#advanceAcknowledgedPromptRevision(write.expectedRevision, revision);
                }
            }
            return { ok: true, chatId: input.chatId, mutationId: input.mutationId, categories: [...input.categories], release, revisions,
                ...(input.autoUpdate === undefined ? {} : { autoUpdate: input.autoUpdate }) };
        } });
    }

    #advanceAcknowledgedPromptRevision(previous, revision) {
        // A release acknowledgement changes only metadata. Carry its revision across
        // pending snapshots that matched before the write, without rebasing older inputs.
        const runs = this.database.prepare(`UPDATE multihog_generation_runs
            SET input_revisions_json = json_set(input_revisions_json, '$.global-config', ?),
                prompt_snapshot_json = json_set(prompt_snapshot_json, '$.inputRevisions.global-config', ?)
            WHERE status IN ('queued', 'streaming', 'barrier_failed')
                AND json_extract(prompt_snapshot_json, '$.status') = 'pending'
                AND json_extract(input_revisions_json, '$.global-config') = ?
            RETURNING id`).all(revision, revision, previous);
        const advanceJobs = this.database.prepare(`UPDATE multihog_generation_jobs
            SET input_revisions_json = json_set(input_revisions_json, '$.global-config', ?)
            WHERE run_id = ? AND status IN ('queued', 'running', 'waiting_retry', 'failed')
                AND json_extract(input_revisions_json, '$.global-config') = ?`);
        for (const run of runs) advanceJobs.run(revision, run.id, previous);
    }

    loadCartridge(input) {
        validateCartridgeLoad(input);
        const { chatId, expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision, mutationId, cartridgeId, groups } = input;
        if (typeof chatId !== 'string' || !/^[0-9a-f-]{36}$/i.test(chatId) || typeof mutationId !== 'string' || !mutationId
            || [expectedChatRevision, expectedGlobalRevision, expectedCampaignRevision].some(value => !Number.isSafeInteger(value) || value < 0)) {
            throw new MultihogStateError('Loaded campaign revisions and a mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'cartridge-load', ...input }, apply: () => {
            const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId);
            if (!chat) throw new MultihogStateError('The reviewed chat no longer exists.', 'CHAT_NOT_FOUND', 404);
            if (Number(chat.revision) !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, Number(chat.revision));
            this.#assertCampaignIdle(chatId);
            const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            const campaign = this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
            if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
            if (campaign.revision !== expectedCampaignRevision) throw new MultihogRevisionConflictError(expectedCampaignRevision, campaign.revision);
            const stored = cartridgeId === '__stock__' ? { payload: getFactoryCartridgePayload() }
                : (global.value.gameCartridges || []).find(row => row.id === cartridgeId);
            if (!stored) throw new MultihogStateError('The inspected cartridge no longer exists.', 'CARTRIDGE_NOT_FOUND', 404);
            const settings = resolvePromptSettings({ ...global.value, ...campaign.value });
            const { keys, removed } = applyCartridgeLoad(settings, stored, groups);
            const now = Date.now(), revisions = {}, affectedCampaigns = [];
            const defaults = resolvePromptSettings({});
            const write = (scope, scopeId, component, current, fields, value, options) => {
                const sparse = Object.fromEntries(fields.map(key => [key,
                    Object.hasOwn(defaults, key) && JSON.stringify(value[key]) === JSON.stringify(defaults[key]) ? undefined : value[key]]));
                const operations = fields.filter(key => JSON.stringify(current.value[key]) !== JSON.stringify(sparse[key]))
                    .map(path => sparse[path] === undefined ? { type: 'delete', path } : { type: 'set', path, value: sparse[path] });
                return operations.length ? this.#applyComponentWrite({ scope, scopeId, component, expectedRevision: current.revision, mutationId, operations }, now, options).revision : current.revision;
            };
            for (const component of [MULTIHOG_COMPONENTS.GLOBAL_CONFIG, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG]) {
                const fields = keys.filter(key => stateAuthorityForKey(key) === component);
                revisions[component] = write(component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG ? GLOBAL_SCOPE : CAMPAIGN_SCOPE,
                    component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG ? GLOBAL_SCOPE_ID : chatId, component,
                    component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG ? global : campaign, fields, settings);
            }
            if (removed.modules.length || removed.snippets.length || removed.systems.length) {
                for (const row of this.#otherCampaignConfigs(chatId)) {
                    const current = this.#componentView(componentRow(row)), value = structuredClone(current.value);
                    remapCustomModuleReferences(value, removed.modules);
                    removeChatSetupCatalogEntries(value, { syspromptIds: removed.snippets, gameSystemIds: removed.systems.map(system => system.id) });
                    for (const system of removed.systems) removeGameSystemReferences(value, system);
                    if (Array.isArray(value.syspromptSectionOrder)) value.syspromptSectionOrder = value.syspromptSectionOrder.filter(key => !removed.snippets.some(id => key === `lib:${id}`));
                    const fields = ['setup', 'blockOrder', 'modulePageSizes', 'syspromptSectionOrder'];
                    if (fields.some(key => JSON.stringify(current.value[key]) !== JSON.stringify(value[key]))) {
                        if (row.deleted_at === null) this.#assertCampaignIdle(row.scope_id);
                        affectedCampaigns.push({ chatId: row.scope_id, revision: write(CAMPAIGN_SCOPE, row.scope_id, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG, current, fields, value, { includeRecycled: true }) });
                    }
                }
            }
            return { ok: true, chatId, cartridgeId, groups, revisions, affectedCampaigns };
        } });
    }

    resetConfiguration({ chatId = '', expectedRevisions, mutationId }) {
        const targets = [{ scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID, component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG }];
        if (chatId) {
            for (const component of Object.values(MULTIHOG_COMPONENTS)) {
                if (component !== MULTIHOG_COMPONENTS.GLOBAL_CONFIG) targets.push({ scope: CAMPAIGN_SCOPE, scopeId: chatId, component });
            }
        }
        if (!mutationId || !expectedRevisions || targets.some(({ component }) =>
            !Number.isInteger(expectedRevisions[component]) || expectedRevisions[component] < 0)) {
            throw new MultihogStateError('All component revisions and mutationId are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'configuration-reset', chatId, expectedRevisions }, apply: () => {
            if (chatId) this.#assertCampaignIdle(chatId);
            const now = Date.now();
            const revisions = {};
            for (const target of targets) {
                const current = this.getComponent(target.scope, target.scopeId, target.component);
                if (current.revision !== expectedRevisions[target.component]) {
                    throw new MultihogRevisionConflictError(expectedRevisions[target.component], current.revision);
                }
                // Scope ownership survives a configuration reset. Books and chats are not deleted.
                const value = target.component === MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG && current.value.lorebookScopeId
                    ? { lorebookScopeId: current.value.lorebookScopeId } : {};
                const payload = serialize(value);
                const revision = current.revision + 1;
                this.database.prepare(`INSERT INTO multihog_components
                    (scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(scope_type, scope_id, component_name)
                    DO UPDATE SET revision=excluded.revision, payload=excluded.payload, checksum=excluded.checksum,
                        mutation_id=excluded.mutation_id, updated_at=excluded.updated_at`)
                    .run(target.scope, target.scopeId, target.component, revision, payload, checksum(payload), mutationId, now);
                revisions[target.component] = revision;
            }
            if (chatId) this.#clearCampaignHistory(chatId);
            recordLifecycleEvent(this.database, { type: 'global:changed', mutationId,
                componentRevisions: { [MULTIHOG_COMPONENTS.GLOBAL_CONFIG]: revisions[MULTIHOG_COMPONENTS.GLOBAL_CONFIG] }, now });
            if (chatId) recordLifecycleEvent(this.database, { type: 'campaign:changed', chatId, mutationId, componentRevisions: revisions, now });
            return { chatId, revisions };
        } });
    }

    /** Apply validated owning-field writes inside the caller's synchronous transaction. */
    #applyComponentWrite({ scope, scopeId, component, expectedRevision, mutationId, operations, variantId = null, actorBindingsOverride = null }, now, options) {
        this.#assertTarget(scope, scopeId, component, options);
        if (variantId && scope !== CAMPAIGN_SCOPE) {
            throw new MultihogStateError('A message variant can own only campaign state.',
                'VARIANT_TARGET_CONFLICT', 409, { variantId, scope });
        }
        if (!mutationId || !Number.isInteger(expectedRevision) || expectedRevision < 0 || !Array.isArray(operations) || !operations.length) {
            throw new MultihogStateError('A mutationId, expectedRevision, and operations are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const current = this.database.prepare(`SELECT * FROM multihog_components
            WHERE scope_type = ? AND scope_id = ? AND component_name = ?`).get(scope, scopeId, component);
        const stored = componentRow(current);
        const actualRevision = Number(current?.revision || 0);
        if (actualRevision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, actualRevision);
        if (variantId && scope === CAMPAIGN_SCOPE && !isSelectedVariantForChat(this.database, variantId, scopeId)) {
            throw new MultihogStateError('The owning swipe is no longer selected for this chat.',
                'VARIANT_TARGET_CONFLICT', 409, { variantId, chatId: scopeId });
        }
        const incomingCredentials = credentialConfigPaths(operations);
        // Paths themselves also need checking: {type:'set', path:'openaiKey', value:...}.
        const forbiddenPaths = operations.filter(op => op.type !== 'delete'
            && credentialConfigPaths(Object.fromEntries(String(op.path || '').split('.').map(key => [key, true]))).length);
        if (incomingCredentials.length || forbiddenPaths.length) {
            throw new MultihogStateError('Credentials belong in the server secret authority, never Multihog configuration.',
                'SECRET_VALUE_REJECTED', 400);
        }
        const value = applyOperations(stripRetiredConnections(stored?.value || {}), operations);
        if (component === MULTIHOG_COMPONENTS.SCHEDULER && Object.hasOwn(value, 'mapEvolutionNextDueBySite')) {
            const due = value.mapEvolutionNextDueBySite;
            if (!due || typeof due !== 'object' || Array.isArray(due) || Object.keys(due).length > 4096
                || Object.entries(due).some(([id, minutes]) => !/^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/.test(id) || !Number.isSafeInteger(minutes) || minutes < 0)) {
                throw new MultihogStateError('Evolution due times require compact site IDs and nonnegative integer minutes.', 'INVALID_SCHEDULE_OVERRIDE', 400);
            }
        }
        if (component === MULTIHOG_COMPONENTS.SCHEDULER && Object.hasOwn(value, 'worldProgressionNextDueAtMinutes')
            && (!Number.isSafeInteger(value.worldProgressionNextDueAtMinutes) || value.worldProgressionNextDueAtMinutes < -1)) {
            throw new MultihogStateError('A World due time must be a nonnegative integer or -1 to clear.', 'INVALID_SCHEDULE_OVERRIDE', 400);
        }
        if (component === MULTIHOG_COMPONENTS.TRACKER && operations.some(operation => pathParts(operation.path)[0] === 'currentMemo')) {
            const bindings = actorBindingsOverride ? validateMemoActorBindings(actorBindingsOverride) : reconcileMemoActorBindings(stored?.value || {}, value.currentMemo);
            if (Object.keys(bindings).length) value.memoActorBindings = bindings;
            else delete value.memoActorBindings;
        }
        if (serialize(value) !== serialize(stripRetiredConnections(value))) {
            throw new MultihogStateError('Direct-provider connection fields are retired. Use a saved generation profile.',
                'RETIRED_CONNECTION_FIELD', 400);
        }
        for (const operation of operations) {
            const key = pathParts(operation.path)[0];
            if (component === MULTIHOG_COMPONENTS.VISUAL
                && ['customPortraits', 'customLocationImages', 'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId'].includes(key)) {
                throw new MultihogStateError('Visual display maps are generated read-only views.', 'VISUAL_REFERENCE_INTENT_REQUIRED', 410);
            }
            if (stateAuthorityForKey(key) !== component) {
                throw new MultihogStateError(`The ${component} component does not own ${key}.`,
                    'FIELD_AUTHORITY_MISMATCH', 400, { component, field: key });
            }
        }
        const policyError = invalidAgentPolicy(value, operations.map(operation => pathParts(operation.path)[0]));
        if (policyError) throw new MultihogStateError(policyError, 'INVALID_AGENT_POLICY', 400);
        const rngError = invalidRngConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (rngError) throw new MultihogStateError(rngError, 'INVALID_RNG_CONFIGURATION', 400);
        if (operations.some(operation => pathParts(operation.path)[0] === 'narratorDefaults')
            && value.narratorDefaults !== undefined && !validNarratorDefaults(value.narratorDefaults)) {
            throw new MultihogStateError('The configured narrator defaults are invalid.', 'INVALID_NARRATOR_DEFAULTS', 400);
        }
        const portraitError = invalidPortraitPromptConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (portraitError) throw new MultihogStateError(portraitError, 'INVALID_PORTRAIT_PROMPTS', 400);
        const imageError = invalidImagePreferences(value, operations.map(operation => pathParts(operation.path)[0]));
        if (imageError) throw new MultihogStateError(imageError, 'INVALID_IMAGE_PREFERENCES', 400);
        const npcError = invalidNpcCardPreferences(value, operations.map(operation => pathParts(operation.path)[0]));
        const relationshipError = invalidRelationshipPreferences(value, operations.map(operation => pathParts(operation.path)[0]));
        if (relationshipError) throw new MultihogStateError(relationshipError, 'INVALID_RELATIONSHIP_PREFERENCES', 400);
        const sectionError = invalidSectionPreferences(value, operations.map(operation => pathParts(operation.path)[0]));
        if (sectionError) throw new MultihogStateError(sectionError, 'INVALID_IDENTITY_SECTIONS', 400);
        const calendarError = invalidCalendarConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (calendarError) throw new MultihogStateError(calendarError, 'INVALID_CALENDAR_CONFIGURATION', 400);
        const moduleEditorError = invalidModuleEditorConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (moduleEditorError) throw new MultihogStateError(moduleEditorError, 'INVALID_MODULE_EDITOR_CONFIGURATION', 400);
        const creatorError = invalidCharacterCreatorConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (creatorError) throw new MultihogStateError(creatorError, 'INVALID_CHARACTER_CREATOR_CONFIGURATION', 400);
        const fullViewError = invalidFullViewPreference(value, operations.map(operation => pathParts(operation.path)[0]));
        if (fullViewError) throw new MultihogStateError(fullViewError, 'INVALID_SECTION_VIEW_PREFERENCE', 400);
        const panelError = invalidPanelConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (panelError) throw new MultihogStateError(panelError, 'INVALID_PANEL_CONFIGURATION', 400);
        const cyoaError = invalidCyoaConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (cyoaError) throw new MultihogStateError(cyoaError, 'INVALID_CYOA_CONFIGURATION', 400);
        if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG && operations.some(operation => ['mapTheme', 'savedMapThemePresets'].includes(pathParts(operation.path)[0]))) externalizeMapThemeImports(this.database, value);
        const themeError = invalidMapThemeConfiguration(value, operations.map(operation => pathParts(operation.path)[0]));
        if (themeError) throw new MultihogStateError(themeError, 'INVALID_MAP_THEME', 400);
        const connectionError = invalidConnectionPreferences(value, operations.map(operation => pathParts(operation.path)[0]));
        if (connectionError) throw new MultihogStateError(connectionError, 'INVALID_CONNECTION_PREFERENCE', 400);
        if (npcError) throw new MultihogStateError(npcError, 'INVALID_NPC_CARD_PREFERENCES', 400);
        if (component === MULTIHOG_COMPONENTS.VISUAL) {
            if (['customPortraits', 'customLocationImages'].some(field => Object.keys(value[field] || {}).length)) {
                throw new MultihogStateError('Existing visual references require verified conversion.', 'VISUAL_REFERENCE_CONVERSION_REQUIRED', 503);
            }
            for (const field of ['customPortraits', 'customLocationImages', 'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId']) delete value[field];
            validateVisualReferences(this.database, scopeId, value.visualReferences || {});
            externalizeVisualImports(this.database, value);
        }
        if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG && operations.some(operation => pathParts(operation.path)[0] === 'npcLibrary')) {
            externalizeLibraryImports(this.database, value);
        }
        const payload = serialize(value);
        const bytes = Buffer.byteLength(payload);
        if (bytes > MAX_COMPONENT_BYTES) {
            throw new MultihogStateError('Multihog component exceeds the 16 MB limit.', 'COMPONENT_TOO_LARGE', 413, { bytes });
        }
        const payloadChecksum = checksum(payload);
        const revision = actualRevision + 1;
        const priorValue = stored?.value || {};
        let undoAvailable = false;
        if (scope === CAMPAIGN_SCOPE && component === MULTIHOG_COMPONENTS.TRACKER
            && priorValue.currentMemo !== undefined && value.currentMemo !== priorValue.currentMemo) {
            undoAvailable = this.#recordMemoHistoryWithinTransaction(scopeId, priorValue.currentMemo, now);
        }
        this.database.prepare(`INSERT INTO multihog_components(
            scope_type, scope_id, component_name, revision, payload, checksum, mutation_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_type, scope_id, component_name) DO UPDATE SET
            revision = excluded.revision, payload = excluded.payload, checksum = excluded.checksum,
            mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`)
            .run(scope, scopeId, component, revision, payload, payloadChecksum, mutationId, now);
        const eventType = scope === GLOBAL_SCOPE ? 'global:changed' : 'campaign:changed';
        const revisions = { [component]: revision };
        const variant = variantId ? this.database.prepare(`SELECT message_id, source_run_id
            FROM multihog_message_variants WHERE id = ?`).get(variantId) : null;
        const chat = scope === CAMPAIGN_SCOPE
            ? this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(scopeId) : null;
        recordLifecycleEvent(this.database, {
            type: eventType, chatId: scope === CAMPAIGN_SCOPE ? scopeId : null,
            chatRevision: chat ? Number(chat.revision) : null, variantId: variantId || null,
            messageId: variant?.message_id || null, generationId: variant?.source_run_id || null,
            componentRevisions: revisions, mutationId,
            payload: { component, operations: operations.map(operation => operation.type) }, now,
        });
        if (variantId && scope === CAMPAIGN_SCOPE) {
            recordComponentEffect(this.database, {
                variantId, chatId: scopeId, component, before: priorValue, after: value,
                paths: [...operations.map(operation => operation.path),
                    ...(component === MULTIHOG_COMPONENTS.TRACKER && operations.some(operation => pathParts(operation.path)[0] === 'currentMemo') ? ['memoActorBindings'] : [])], now,
            });
        }
        const response = { scope, scopeId, component, revision, checksum: payloadChecksum, value, committedAt: now, idempotent: false,
            ...(component === MULTIHOG_COMPONENTS.TRACKER ? { undoAvailable } : {}) };
        return component === MULTIHOG_COMPONENTS.VISUAL ? this.#componentView(response) : response;
    }

    renameMemoActor({ chatId, actorId, label, expectedChatRevision, expectedTrackerRevision, mutationId, ...extra }) {
        if (Object.keys(extra).length || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 1
            || !Number.isSafeInteger(expectedTrackerRevision) || expectedTrackerRevision < 1) {
            throw new MultihogStateError('Inspected chat and tracker revisions are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId,
            request: { action: 'memo-actor.rename', chatId, actorId, label, expectedChatRevision, expectedTrackerRevision }, apply: () => {
                this.#assertTarget(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.TRACKER);
                this.#assertCampaignIdle(chatId);
                const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(chatId);
                if (chat.revision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, chat.revision);
                const tracker = this.getStoredComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.TRACKER);
                if (tracker.revision !== expectedTrackerRevision) throw new MultihogRevisionConflictError(expectedTrackerRevision, tracker.revision);
                const prepared = prepareMemoActorRename(tracker.value, actorId, label);
                const result = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId, component: MULTIHOG_COMPONENTS.TRACKER,
                    expectedRevision: expectedTrackerRevision, mutationId, operations: [{ type: 'set', path: 'currentMemo', value: prepared.memo }],
                    actorBindingsOverride: prepared.bindings }, Date.now());
                return { chatId, chatRevision: chat.revision, actorId, label: prepared.bindings[actorId].label,
                    componentRevisions: { tracker: result.revision }, undoAvailable: result.undoAvailable };
            } });
    }

    readNpcRelationship({ chatId, expectedRevision, loadToken, entryId }, chats) {
        chats.validateLoadedChat({ chatId, expectedRevision, loadToken });
        return inspectNpcRelationship(this, chatId, entryId);
    }

    commitLibraryPlayerCard(input, chats) {
        const { chatId, expectedChatRevision, expectedTrackerRevision, expectedGlobalRevision, libraryId, loadToken, mutationId } = input || {};
        if (!input || Object.keys(input).some(key => !['chatId', 'expectedChatRevision', 'expectedTrackerRevision', 'expectedGlobalRevision', 'libraryId', 'loadToken', 'mutationId'].includes(key))
            || ![chatId, libraryId, loadToken, mutationId].every(value => typeof value === 'string' && value.trim() && value.length <= 2048)
            || ![expectedChatRevision, expectedTrackerRevision, expectedGlobalRevision].every(value => Number.isSafeInteger(value) && value >= 0)) {
            throw new MultihogStateError('A loaded, revisioned library Player Card intent is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'library-player-card', chatId,
            expectedChatRevision, expectedTrackerRevision, expectedGlobalRevision, libraryId }, apply: () => {
            this.#assertCampaignIdle(chatId);
            chats.validateLoadedChat({ chatId, expectedRevision: expectedChatRevision, loadToken });
            const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
            const record = global.value.npcLibrary?.find(row => row.id === libraryId);
            if (!record) throw new MultihogStateError('The inspected library record no longer exists.', 'NPC_LIBRARY_NOT_FOUND', 404);
            const tracker = this.getComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.TRACKER);
            const card = { name: record.name, bio: record.content || '', wordCount: tracker.value.playerCharacter?.wordCount || 150, timestamp: Date.now() };
            const result = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId, component: MULTIHOG_COMPONENTS.TRACKER,
                expectedRevision: expectedTrackerRevision, mutationId, operations: [{ type: 'set', path: 'playerCharacter', value: card }] }, Date.now());
            return { ...result, mutationId, libraryId, globalRevision: global.revision, record: structuredClone(record) };
        } });
    }

    commitNpcRelationship({ inspection, operation, loadToken, mutationId }, chats) {
        if (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128 || typeof loadToken !== 'string' || !loadToken) {
            throw new MultihogStateError('A loaded revisioned relationship intent is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        validateNpcRelationshipRequest(inspection, operation);
        return commitGenerationMutation(this, { mutationId, request: { action: 'npc-relationship', inspection, operation }, apply: () => {
            this.#assertCampaignIdle(inspection.chatId);
            const current = this.readNpcRelationship({ chatId: inspection.chatId, expectedRevision: inspection.chatRevision,
                loadToken, entryId: inspection.entryId }, chats);
            if (RELATIONSHIP_INSPECTION_FIELDS.some(key => current.inspection[key] !== inspection[key])) {
                throw new MultihogStateError('The inspected NPC relationship changed. Reopen its card.', 'REVISION_CONFLICT', 409);
            }
            const result = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: inspection.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
                expectedRevision: inspection.trackerRevision, mutationId, operations: npcRelationshipOperations(current, operation, Date.now()) }, Date.now());
            return { ...result, mutationId, entryId: inspection.entryId, operation,
                inspection: { ...inspection, trackerRevision: result.revision }, affectedIds: [inspection.entryId] };
        } });
    }

    commitLoreDefinition({ expectedRevision, mutationId, operation }) {
        if (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128 || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
            throw new MultihogStateError('A global revision and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        validateLoreDefinitionOperation(operation);
        return commitGenerationMutation(this, { mutationId, request: { action: 'lore-definition', expectedRevision, operation }, apply: () => {
            const current = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            if (current.revision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, current.revision);
            const prepared = prepareLoreDefinitionOperation(current.value, operation);
            const result = this.#applyComponentWrite({ scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID, component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG,
                expectedRevision, mutationId, operations: [{ type: prepared.remove ? 'delete' : 'set', path: prepared.field,
                    ...(prepared.remove ? {} : { value: prepared.value }) }] }, Date.now());
            return { ...result, mutationId, operation, affectedIds: prepared.affectedIds };
        } });
    }

    commitNpcLibrary({ expectedRevision, mutationId, operations }) {
        if (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 200
            || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
            throw new MultihogStateError('A global revision and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'npc-library.commit', expectedRevision, operations }, apply: () => {
            const current = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            if (current.revision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, current.revision);
            const prepared = prepareNpcLibraryOperations(current.value, operations);
            const catalog = prepared.value.npcLibrary;
            const result = this.#applyComponentWrite({ scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID,
                component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG, expectedRevision, mutationId,
                operations: [catalog.length ? { type: 'set', path: 'npcLibrary', value: catalog } : { type: 'delete', path: 'npcLibrary' }] }, Date.now());
            return { ...result, affectedIds: prepared.affectedIds,
                records: prepared.affectedIds.map(id => result.value.npcLibrary?.find(record => record.id === id) || null) };
        } });
    }

    /** Manual approvals resolve the persisted subject, not browser-supplied names or maps. */
    commitVisualReference({ chatId, expectedChatRevision, expectedVisualRevision, target, reference, mutationId, variantId = null }) {
        if (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 200
            || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 1
            || !Number.isSafeInteger(expectedVisualRevision) || expectedVisualRevision < 0) {
            throw new MultihogStateError('A loaded chat, visual revision and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        if (!target || Object.keys(target).some(key => !['subjectId', 'subjectChecksum'].includes(key))
            || !/^[a-f0-9]{64}$/.test(target.subjectChecksum || '')
            || (reference !== null && (typeof reference !== 'string' || !reference
                || reference.length > 12 * 1024 * 1024
                || !/^(?:data:image\/|https?:\/\/|\/?user\/images\/|\/api\/multihog\/images\/media\/)/.test(reference)))) {
            throw new MultihogStateError('An immutable subject and image reference or explicit clear are required.', 'INVALID_VISUAL_REFERENCE', 400);
        }
        const request = { action: 'visual.reference.commit', chatId, expectedChatRevision, expectedVisualRevision, target, reference, variantId };
        return commitGenerationMutation(this, { mutationId, request, apply: () => {
            this.#assertTarget(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.VISUAL);
            this.#assertCampaignIdle(chatId);
            const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(chatId);
            if (chat.revision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, chat.revision);
            const subject = readVisualSubject(this.database, chatId, target.subjectId);
            if (subject.checksum !== target.subjectChecksum) {
                throw new MultihogStateError('The committed image subject changed. Reopen its editor.', 'VISUAL_SUBJECT_CONFLICT', 409);
            }
            if (reference?.startsWith('/api/multihog/images/media/')) this.images.media(reference.slice('/api/multihog/images/media/'.length));
            const visual = this.getStoredComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.VISUAL);
            const references = applyVisualReference(this.database, chatId, visual.value.visualReferences || {}, target, reference);
            const result = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId,
                component: MULTIHOG_COMPONENTS.VISUAL, expectedRevision: expectedVisualRevision, mutationId, variantId,
                operations: [{ type: reference === null ? 'delete' : 'set', path: `visualReferences.${subject.id}`,
                    ...(reference === null ? {} : { value: references[subject.id] }) }] }, Date.now());
            return { ...result, subjectId: subject.id, reference: result.value.visualReferences?.[subject.id] || null };
        } });
    }

    /** Explicit reassignment consumes one retained record and never replaces a pictured subject. */
    reassignVisualReference({ chatId, expectedChatRevision, expectedVisualRevision, target, unassignedId, mutationId, ...extra }) {
        if (Object.keys(extra).length || typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 200
            || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 1
            || !Number.isSafeInteger(expectedVisualRevision) || expectedVisualRevision < 0
            || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(unassignedId || '')) {
            throw new MultihogStateError('An inspected retained-image reassignment contract is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const request = { action: 'visual.reference.reassign', chatId, expectedChatRevision, expectedVisualRevision, target, unassignedId };
        return commitGenerationMutation(this, { mutationId, request, apply: () => {
            this.#assertTarget(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.VISUAL);
            this.#assertCampaignIdle(chatId);
            const chat = this.database.prepare('SELECT revision FROM chats WHERE id=?').get(chatId);
            if (chat.revision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, chat.revision);
            const visual = this.getStoredComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.VISUAL);
            if (visual.revision !== expectedVisualRevision) throw new MultihogRevisionConflictError(expectedVisualRevision, visual.revision);
            const retained = visual.value.unassignedVisualReferences?.[unassignedId];
            if (!retained) throw new MultihogStateError('The retained image is no longer available.', 'UNASSIGNED_IMAGE_NOT_FOUND', 404);
            const references = applyVisualReference(this.database, chatId, visual.value.visualReferences || {}, target, retained.reference);
            const subject = readVisualSubject(this.database, chatId, target.subjectId);
            if (retained.field !== subject.field) throw new MultihogStateError('This retained image belongs to a different visual category.', 'VISUAL_CATEGORY_CONFLICT', 409);
            if (Object.hasOwn(visual.value.visualReferences || {}, subject.id)) {
                throw new MultihogStateError('Clear the existing image explicitly before reassigning another.', 'VISUAL_REFERENCE_EXISTS', 409);
            }
            if (retained.reference.startsWith('/api/multihog/images/media/')) this.images.media(retained.reference.slice('/api/multihog/images/media/'.length));
            const result = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId, component: MULTIHOG_COMPONENTS.VISUAL,
                expectedRevision: expectedVisualRevision, mutationId, operations: [
                    { type: 'set', path: `visualReferences.${subject.id}`, value: references[subject.id] },
                    { type: 'delete', path: `unassignedVisualReferences.${unassignedId}` },
                ] }, Date.now());
            return { ...result, subjectId: subject.id, unassignedId, reference: result.value.visualReferences[subject.id] };
        } });
    }

    /** Explicit bulk clear; the browser never supplies replacement reference maps. */
    clearVisualReferences({ chatId, expectedChatRevision, expectedVisualRevision, fields, mutationId, ...extra }) {
        if (typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 200
            || !Number.isSafeInteger(expectedChatRevision) || expectedChatRevision < 1
            || !Number.isSafeInteger(expectedVisualRevision) || expectedVisualRevision < 0) {
            throw new MultihogStateError('A loaded chat, visual revision and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        if (Object.keys(extra).length || !Array.isArray(fields) || !fields.length || fields.length > 2
            || new Set(fields).size !== fields.length
            || fields.some(field => !['customPortraits', 'customLocationImages'].includes(field))) {
            throw new MultihogStateError('Explicit portrait/location reference fields are required.', 'INVALID_VISUAL_CLEAR', 400);
        }
        const request = { action: 'visual.references.clear', chatId, expectedChatRevision, expectedVisualRevision, fields };
        return commitGenerationMutation(this, { mutationId, request, apply: () => {
            this.#assertTarget(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.VISUAL);
            this.#assertCampaignIdle(chatId);
            const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(chatId);
            if (chat.revision !== expectedChatRevision) throw new MultihogRevisionConflictError(expectedChatRevision, chat.revision);
            const visual = this.getStoredComponent(CAMPAIGN_SCOPE, chatId, MULTIHOG_COMPONENTS.VISUAL);
            const references = visual.value.visualReferences || {};
            const display = projectVisualReferences(this.database, chatId, references);
            const all = fields.length === 2;
            const ids = Object.keys(references).filter(id => all || (display.bySubjectId[id].available
                && fields.includes(display.bySubjectId[id].category === 'LOC' ? 'customLocationImages' : 'customPortraits')));
            const unassigned = Object.entries(visual.value.unassignedVisualReferences || {}).filter(([, record]) => all || fields.includes(record.field));
            const clearedReferences = ids.length + unassigned.length;
            const operations = [...ids.map(id => ({ type: 'delete', path: `visualReferences.${id}` })),
                ...unassigned.map(([id]) => ({ type: 'delete', path: `unassignedVisualReferences.${id}` }))];
            if (!operations.length) operations.push({ type: 'set', path: 'visualReferences', value: references });
            const result = this.#applyComponentWrite({ scope: CAMPAIGN_SCOPE, scopeId: chatId,
                component: MULTIHOG_COMPONENTS.VISUAL, expectedRevision: expectedVisualRevision, mutationId,
                operations }, Date.now());
            return { ...result, clearedReferences, clearedFields: fields };
        } });
    }

    commitComponent({ scope, scopeId, component, expectedRevision, mutationId, operations, variantId = null }) {
        this.#assertTarget(scope, scopeId, component);
        if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG && Array.isArray(operations)
            && operations.some(operation => ['routerModules', 'routerCustomTags'].includes(pathParts(operation.path)[0]))) {
            throw new MultihogStateError('Lore category definitions require inspected owning operations.', 'LORE_DEFINITION_INTENT_REQUIRED', 410);
        }
        if (component === MULTIHOG_COMPONENTS.MAP && Array.isArray(operations)
            && operations.some(operation => Object.values(SKELETON_SOURCE_FIELDS).includes(pathParts(operation.path)[0]))) {
            throw new MultihogStateError('Skeleton source choices require inspected immutable-book intents.', 'SKELETON_SOURCE_INTENT_REQUIRED', 410);
        }
        if (component === MULTIHOG_COMPONENTS.TRACKER && Array.isArray(operations)
            && operations.some(operation => pathParts(operation.path)[0] === 'memoActorBindings')) {
            throw new MultihogStateError('Memo actor bindings belong to the owning memo writer.', 'MEMO_ACTOR_INTENT_REQUIRED', 410);
        }
        if (component === MULTIHOG_COMPONENTS.VISUAL && Array.isArray(operations)
            && operations.some(operation => ['visualReferences', 'unassignedVisualReferences', 'customPortraits', 'customLocationImages',
                'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId'].includes(pathParts(operation.path)[0]))) {
            throw new MultihogStateError('Visual references require inspected subject or clear intents.', 'VISUAL_REFERENCE_INTENT_REQUIRED', 410);
        }
        if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG && Array.isArray(operations)
            && operations.some(operation => pathParts(operation.path)[0] === 'npcLibrary')) {
            throw new MultihogStateError('NPC library writes require immutable record intents.', 'NPC_LIBRARY_INTENT_REQUIRED', 410);
        }
        if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG && Array.isArray(operations)
            && operations.some(operation => pathParts(operation.path)[0] === 'gameCartridges')) {
            if (credentialConfigPaths(operations).length) throw new MultihogStateError('Credentials cannot enter configuration.', 'SECRET_VALUE_REJECTED', 400);
            throw new MultihogStateError('Game Cartridges require inspected library operations.', 'CARTRIDGE_INTENT_REQUIRED', 410);
        }
        if (component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG && Array.isArray(operations)
            && operations.some(operation => STRUCTURAL_CATALOG_FIELDS.includes(pathParts(operation.path)[0]))) {
            if (credentialConfigPaths(operations).length) throw new MultihogStateError('Credentials cannot enter configuration.', 'SECRET_VALUE_REJECTED', 400);
            throw new MultihogStateError('Catalog definitions require inspected owning operations.', 'CATALOG_INTENT_REQUIRED', 410);
        }
        if (variantId && scope !== CAMPAIGN_SCOPE) {
            throw new MultihogStateError('A message variant can own only campaign state.',
                'VARIANT_TARGET_CONFLICT', 409, { variantId, scope });
        }
        if (!mutationId || !Number.isInteger(expectedRevision) || expectedRevision < 0 || !Array.isArray(operations) || !operations.length) {
            throw new MultihogStateError('A mutationId, expectedRevision, and operations are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const request = { scope, scopeId, component, expectedRevision, operations,
            ...(variantId ? { variantId } : {}) };
        const requestChecksum = checksum(request);
        const now = Date.now();
        const recovery = getRegisteredRecoveryLog(this.userRoot);
        recovery?.reconcileCommittedLedger(this.database);
        const sequence = recovery?.reserveSequence();
        this.database.exec('BEGIN IMMEDIATE');
        const sessions = recovery ? RECOVERY_TABLES.map(table => ({ table,
            session: this.database.createSession({ table }) })) : [];
        let committed = false;
        try {
            const receipt = this.database.prepare(`SELECT request_checksum, response_json FROM multihog_mutation_receipts
                WHERE mutation_id = ?`).get(mutationId);
            if (receipt) {
                if (receipt.request_checksum !== requestChecksum) throw new MultihogMutationReuseError();
                const response = { ...parse(receipt.response_json, {}), idempotent: true };
                if (response.value) {
                    response.value = stripRetiredConnections(response.value);
                    response.checksum = checksum(response.value);
                }
                const ledger = this.database.prepare('SELECT sequence, result_checksum FROM user_commit_ledger WHERE mutation_id = ?')
                    .get(mutationId);
                if (recovery && ledger && !recovery.hasCommit(ledger.sequence, mutationId)) {
                    recovery.commit(ledger.sequence, mutationId, ledger.result_checksum);
                }
                this.database.exec('COMMIT');
                committed = true;
                return response;
            }
            if (scope === CAMPAIGN_SCOPE) assertNoCompanionRun(this.database, scopeId);
            const response = this.#applyComponentWrite({ scope, scopeId, component, expectedRevision,
                mutationId, operations, variantId }, now);
            const responseJson = serialize(response);
            this.database.prepare(`INSERT INTO multihog_mutation_receipts(
                mutation_id, scope_type, scope_id, component_name, request_checksum,
                expected_revision, response_json, committed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(mutationId, scope, scopeId, component, requestChecksum, expectedRevision, responseJson, now);
            this.#pruneWithinTransaction(now);
            if (recovery) {
                const resultChecksum = checksum(responseJson);
                this.database.prepare(`INSERT INTO user_commit_ledger(sequence, mutation_id, domain, request_checksum,
                    result_checksum, committed_at) VALUES (?, ?, 'multihog-state', ?, ?, ?)`)
                    .run(sequence, mutationId, requestChecksum, resultChecksum, now);
                const changesets = sessions.map(item => ({ table: item.table, data: item.session.changeset() }))
                    .filter(item => item.data.length > 0);
                recovery.prepare(sequence, mutationId, requestChecksum, changesets);
            }
            this.testHooks.beforeCommit?.();
            this.database.exec('COMMIT');
            committed = true;
            this.testHooks.afterCommit?.();
            if (recovery) recovery.commit(sequence, mutationId, checksum(responseJson));
            return response;
        } catch (error) {
            if (!committed) this.database.exec('ROLLBACK');
            throw error;
        } finally {
            for (const item of sessions) {
                try { item.session.close(); } catch { /* already closed */ }
            }
        }
    }

    #pruneWithinTransaction(now) {
        this.database.prepare('DELETE FROM multihog_mutation_receipts WHERE committed_at < ?')
            .run(now - RECEIPT_MAX_AGE_MS);
        this.database.prepare(`DELETE FROM multihog_mutation_receipts WHERE mutation_id NOT IN (
            SELECT mutation_id FROM multihog_mutation_receipts ORDER BY committed_at DESC LIMIT ?
        )`).run(RECEIPT_LIMIT);
        this.database.prepare(`DELETE FROM multihog_lifecycle_events WHERE sequence NOT IN (
            SELECT sequence FROM multihog_lifecycle_events ORDER BY sequence DESC LIMIT ?
        )`).run(EVENT_LIMIT);
    }

    /** Terminal runs retain identity and status while large prompt/job payloads age out. */
    #maintainGenerationHistoryWithinTransaction(now, preserveRunId) {
        const terminal = `r.status IN ('finalized', 'aborted', 'failed') AND r.draft_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM multihog_generation_jobs pending
                WHERE pending.run_id = r.id AND pending.status NOT IN ('succeeded', 'waived', 'cancelled'))`;
        const removable = this.database.prepare(`SELECT r.id FROM multihog_generation_runs r
            WHERE ${terminal} AND r.id <> ?
              AND r.updated_at < ?
              AND NOT EXISTS (SELECT 1 FROM chat_mutation_receipts receipt
                  WHERE receipt.mutation_id = r.mutation_id
                     OR json_extract(receipt.response_json, '$.runId') = r.id)
              AND NOT EXISTS (SELECT 1 FROM multihog_generation_receipts receipt
                  WHERE json_extract(receipt.response_json, '$.runId') = r.id)
              AND NOT EXISTS (SELECT 1 FROM multihog_stale_waivers waiver
                  JOIN multihog_generation_receipts receipt ON receipt.mutation_id = waiver.mutation_id
                  WHERE waiver.run_id = r.id)
            ORDER BY r.updated_at, r.id LIMIT ?`)
            .all(preserveRunId, now - GENERATION_RUN_RETENTION_MS, GENERATION_MAINTENANCE_BATCH);
        const remove = this.database.prepare('DELETE FROM multihog_generation_runs WHERE id = ?');
        for (const row of removable) remove.run(row.id);
        const compactable = this.database.prepare(`WITH sized AS MATERIALIZED (
            SELECT r.id, r.updated_at,
                length(CAST(r.profile_snapshot_json AS BLOB)) - 2
                + length(CAST(r.prompt_snapshot_json AS BLOB)) - 2
                + length(CAST(r.input_revisions_json AS BLOB)) - 2
                + coalesce(length(CAST(r.error_json AS BLOB)), 0)
                + coalesce((SELECT sum(length(CAST(j.dependencies_json AS BLOB)) - 2
                    + length(CAST(j.input_revisions_json AS BLOB)) - 2
                    + length(CAST(j.payload_json AS BLOB)) - 2
                    + coalesce(length(CAST(j.output_json AS BLOB)), 0)
                    + coalesce(length(CAST(j.error_json AS BLOB)), 0))
                    FROM multihog_generation_jobs j WHERE j.run_id = r.id), 0)
                + coalesce((SELECT sum(length(CAST(t.call_json AS BLOB))
                    + length(CAST(t.result_json AS BLOB)) + coalesce(length(t.effects), 0))
                    FROM multihog_narrator_tools t WHERE t.run_id = r.id), 0) AS payload_bytes
            FROM multihog_generation_runs r
            WHERE ${terminal}
        ), retained AS (
            SELECT id, updated_at, payload_bytes, row_number() OVER newest AS position,
                sum(payload_bytes) OVER newest AS bytes FROM sized
            WINDOW newest AS (ORDER BY updated_at DESC, id DESC ROWS UNBOUNDED PRECEDING)
        )
        SELECT id FROM retained WHERE id <> ? AND payload_bytes > 0 AND (position > ? OR bytes > ?)
            ORDER BY updated_at, id LIMIT ?`)
            .all(preserveRunId, FULL_GENERATION_RUN_LIMIT, FULL_GENERATION_HISTORY_BYTES, GENERATION_MAINTENANCE_BATCH);
        const compactRun = this.database.prepare(`UPDATE multihog_generation_runs SET
            profile_snapshot_json = '{}', prompt_snapshot_json = '{}', input_revisions_json = '{}',
            error_json = NULL WHERE id = ?`);
        const compactJobs = this.database.prepare(`UPDATE multihog_generation_jobs SET
            dependencies_json = '[]', input_revisions_json = '{}', payload_json = '{}',
            output_json = NULL, error_json = NULL WHERE run_id = ?`);
        for (const row of compactable) {
            compactRun.run(row.id);
            compactJobs.run(row.id);
            this.database.prepare('DELETE FROM multihog_narrator_tools WHERE run_id = ?').run(row.id);
        }
        return { removed: removable.length, compacted: compactable.length };
    }

    eventCursor() {
        return Number(this.database.prepare(`SELECT seq FROM sqlite_sequence
            WHERE name = 'multihog_lifecycle_events'`).get()?.seq || 0);
    }

    /** A notification feed, not a mutation replay log. Gaps require an authoritative reload. */
    eventFeed({ chatId = null, after = 0, limit = 100 } = {}) {
        if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) {
            throw new MultihogStateError('A non-negative cursor and positive limit are required.', 'INVALID_EVENT_CURSOR', 400);
        }
        const head = this.eventCursor();
        const floor = Number(this.database.prepare('SELECT min(sequence) AS sequence FROM multihog_lifecycle_events').get().sequence || head + 1);
        const resetRequired = after > head || after < floor - 1;
        const events = resetRequired ? [] : this.listEvents({ chatId, after, limit });
        const cursor = events.at(-1)?.sequence ?? head;
        return { events, cursor, head, floor, resetRequired, hasMore: cursor < head };
    }

    listEvents({ chatId = null, after = 0, limit = 100 } = {}) {
        const bounded = Math.max(1, Math.min(Number(limit) || 100, 500));
        const rows = chatId
            ? this.database.prepare(`SELECT * FROM multihog_lifecycle_events
                WHERE sequence > ? AND chat_id = ? ORDER BY sequence LIMIT ?`).all(after, chatId, bounded)
            : this.database.prepare(`SELECT * FROM multihog_lifecycle_events
                WHERE sequence > ? ORDER BY sequence LIMIT ?`).all(after, bounded);
        return rows.map(row => ({
            sequence: Number(row.sequence), type: row.event_type, chatId: row.chat_id,
            messageId: row.message_id, variantId: row.variant_id, generationId: row.generation_id,
            chatRevision: row.chat_revision == null ? null : Number(row.chat_revision),
            componentRevisions: parse(row.component_revisions_json, {}), mutationId: row.mutation_id,
            payload: parse(row.payload_json, {}), committedAt: Number(row.committed_at),
        }));
    }

    saveGenerationProfile({ id = null, name, provider, config = {}, secretRefs = {}, expectedRevision, mutationId, nativeSettingsRevision }) {
        const cleanName = String(name || '').trim();
        const cleanProvider = String(provider || '').trim().toLowerCase();
        if (!cleanName || cleanName.length > 120 || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(cleanProvider)
            || !config || typeof config !== 'object' || Array.isArray(config)
            || !secretRefs || typeof secretRefs !== 'object' || Array.isArray(secretRefs)
            || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
            throw new MultihogStateError('A profile name, provider, and expectedRevision are required.', 'INVALID_PROFILE', 400);
        }
        if (!mutationId) throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        if (nativeSettingsRevision !== undefined && (!Number.isSafeInteger(nativeSettingsRevision) || nativeSettingsRevision < 1)) {
            throw new MultihogStateError('An acknowledged native settings revision is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const forbidden = credentialConfigPaths(config);
        if (forbidden.length) {
            throw new MultihogStateError('Generation profiles may contain secret references, never secret values.',
                'SECRET_VALUE_REJECTED', 400, { fields: forbidden });
        }
        const invalidRefs = invalidSecretReferencePaths(secretRefs);
        if (invalidRefs.length) {
            throw new MultihogStateError('Generation profiles may reference only registered server secret authorities.',
                'INVALID_SECRET_REFERENCE', 400, { fields: invalidRefs });
        }
        const configJson = serialize(config);
        const secretRefsJson = serialize(secretRefs);
        if (Buffer.byteLength(configJson) > 256 * 1024 || Buffer.byteLength(secretRefsJson) > 16 * 1024) {
            throw new MultihogStateError('Generation profile configuration is too large.', 'PROFILE_TOO_LARGE', 413);
        }
        const now = Date.now();
        return commitGenerationMutation(this, { mutationId,
            request: { action: 'generation.profile.save', id, name: cleanName, provider: cleanProvider,
                config, secretRefs, expectedRevision, ...(nativeSettingsRevision === undefined ? {} : { nativeSettingsRevision }) }, apply: () => {
                if (nativeSettingsRevision !== undefined) {
                    const native = readNativeGenerationProfile(this, { expectedRevision: nativeSettingsRevision });
                    if (native.provider !== cleanProvider || serialize(native.config) !== configJson || serialize(native.secretRefs) !== secretRefsJson) {
                        throw new MultihogStateError('The captured connection no longer matches native settings.', 'NATIVE_PROFILE_MISMATCH', 409);
                    }
                }
                const profileId = id || crypto.randomUUID();
                const current = this.database.prepare('SELECT revision FROM multihog_generation_profiles WHERE id = ?').get(profileId);
                const actualRevision = Number(current?.revision || 0);
                if (actualRevision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, actualRevision);
                if (!current && Number(this.database.prepare('SELECT count(*) AS n FROM multihog_generation_profiles').get().n) >= 256) {
                    throw new MultihogStateError('Generation profiles are limited to 256 per user.', 'PROFILE_LIMIT_REACHED', 409);
                }
                const revision = actualRevision + 1;
                this.database.prepare(`INSERT INTO multihog_generation_profiles(
                id, name, provider, config_json, secret_refs_json, revision, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET name = excluded.name, provider = excluded.provider,
                config_json = excluded.config_json, secret_refs_json = excluded.secret_refs_json,
                revision = excluded.revision, updated_at = excluded.updated_at`)
                    .run(profileId, cleanName, cleanProvider, configJson, secretRefsJson, revision, now, now);
                return profileRow(this.database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?').get(profileId));
            } });
    }

    listGenerationProfiles() {
        getRegisteredRecoveryLog(this.userRoot)?.reconcileCommittedLedger(this.database);
        return this.database.prepare(`SELECT * FROM multihog_generation_profiles
            ORDER BY name COLLATE NOCASE, id`).all().map(profileRow);
    }

    deleteGenerationProfile({ id, expectedRevision, mutationId }) {
        const profileId = String(id || '');
        if (!profileId || !Number.isInteger(expectedRevision) || expectedRevision < 1) {
            throw new MultihogStateError('A profile ID and expectedRevision are required.', 'INVALID_PROFILE', 400);
        }
        if (!mutationId) throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        return commitGenerationMutation(this, {
            mutationId,
            request: { action: 'generation.profile.delete', id: profileId, expectedRevision },
            apply: () => {
                const current = this.database.prepare('SELECT revision FROM multihog_generation_profiles WHERE id = ?').get(profileId);
                if (!current) throw new MultihogStateError('Generation profile not found.', 'GENERATION_PROFILE_NOT_FOUND', 404);
                const actualRevision = Number(current.revision);
                if (actualRevision !== expectedRevision) throw new MultihogRevisionConflictError(expectedRevision, actualRevision);
                this.database.prepare('DELETE FROM multihog_generation_profiles WHERE id = ?').run(profileId);
                return { id: profileId, deleted: true, revision: actualRevision };
            },
        });
    }

    queueUtilityRun({
        callerId,
        purpose,
        scope = GLOBAL_SCOPE,
        chatId = null,
        expectedChatRevision = null,
        profileId,
        expectedProfileRevision,
        messages,
        tools = [],
        policy = {},
        intent,
        expectedGlobalRevision,
        expectedCampaignRevision,
        expectedTrackerRevision,
        expectedVisualRevision,
        expectedCompanionRevision,
        mutationId,
    }) {
        const cleanCallerId = String(callerId || '').trim();
        if (cleanCallerId === 'companion-agent-turn') {
            throw new MultihogStateError('Browser-owned Companion requests are retired. Reload the current client.', 'LEGACY_COMPANION_REQUEST', 410);
        }
        const cleanPurpose = String(purpose || '').trim();
        const cleanProfileId = String(profileId || '').trim();
        const cleanChatId = scope === CAMPAIGN_SCOPE ? String(chatId || '').trim() : null;
        if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(cleanCallerId)
            || !cleanPurpose || cleanPurpose.length > 160
            || ![GLOBAL_SCOPE, CAMPAIGN_SCOPE].includes(scope)
            || !cleanProfileId || !Number.isInteger(expectedProfileRevision) || expectedProfileRevision < 1) {
            throw new MultihogStateError('Utility generation identity and profile revision are required.',
                'INVALID_UTILITY_REQUEST', 400);
        }
        if (!mutationId) throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        const intentSpec = validateUtilityIntentRequest({ callerId: cleanCallerId, purpose: cleanPurpose, scope,
            chatId: scope === CAMPAIGN_SCOPE ? cleanChatId : chatId, expectedChatRevision,
            intent, expectedGlobalRevision, expectedCampaignRevision, expectedTrackerRevision, expectedVisualRevision, expectedCompanionRevision, messages, tools, policy });
        if (!intentSpec) validateUtilityPayload(messages, tools, policy);
        const now = Date.now();
        return commitGenerationMutation(this, {
            mutationId,
            request: {
                action: 'utility.queue', callerId: cleanCallerId, purpose: cleanPurpose, scope,
                chatId: cleanChatId, expectedChatRevision, profileId: cleanProfileId,
                expectedProfileRevision, messages, tools, policy, intent, expectedGlobalRevision, expectedCampaignRevision, expectedTrackerRevision, expectedVisualRevision, expectedCompanionRevision,
            },
            apply: () => {
                let payload = { messages, tools, policy };
                const profile = this.database.prepare('SELECT * FROM multihog_generation_profiles WHERE id = ?')
                    .get(cleanProfileId);
                if (!profile) {
                    throw new MultihogStateError('Generation profile not found.', 'GENERATION_PROFILE_NOT_FOUND', 404);
                }
                if (Number(profile.revision) !== expectedProfileRevision) {
                    throw new MultihogRevisionConflictError(expectedProfileRevision, Number(profile.revision));
                }
                let inputRevisions = { profile: Number(profile.revision) };
                if (scope === CAMPAIGN_SCOPE) {
                    if (!cleanChatId || !Number.isInteger(expectedChatRevision) || expectedChatRevision < 1) {
                        throw new MultihogStateError('Campaign utility generation requires chatId and expectedChatRevision.',
                            'REVISION_CONTRACT_REQUIRED', 428);
                    }
                    const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL')
                        .get(cleanChatId);
                    if (!chat) throw new MultihogStateError('Chat not found.', 'CHAT_NOT_FOUND', 404);
                    if (Number(chat.revision) !== expectedChatRevision) {
                        throw new MultihogRevisionConflictError(expectedChatRevision, Number(chat.revision));
                    }
                    inputRevisions = this.#generationInputRevisions(cleanChatId, profile.revision).revisions;
                } else {
                    const globalRevision = Number(this.database.prepare(`SELECT revision FROM multihog_components
                        WHERE scope_type = 'global' AND scope_id = 'current' AND component_name = 'global-config'`)
                        .get()?.revision || 0);
                    inputRevisions.globalConfig = globalRevision;
                }
                if (intentSpec) {
                    const global = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
                    if (global.revision !== expectedGlobalRevision) throw new MultihogRevisionConflictError(expectedGlobalRevision, global.revision);
                    const components = { [MULTIHOG_COMPONENTS.GLOBAL_CONFIG]: global };
                    let values = global.value;
                    inputRevisions.globalConfig = global.revision;
                    if (scope === CAMPAIGN_SCOPE) {
                        const campaign = this.getComponent(CAMPAIGN_SCOPE, cleanChatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
                        if (campaign.revision !== expectedCampaignRevision) throw new MultihogRevisionConflictError(expectedCampaignRevision, campaign.revision);
                        components[MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG] = campaign;
                        inputRevisions.campaignConfig = campaign.revision;
                        values = { ...values, ...campaign.value };
                    }
                    let main = null;
                    if (intentSpec.kind !== 'tracker-theme') {
                        const sources = loadPromptSources({ userRoot: this.userRoot, database: this.database, components });
                        inputRevisions.nativeSettings = sources.nativeSettingsRevision;
                        main = sources.managedMain ?? sources.promptManager.main;
                    }
                    if (intentSpec.tracker && (intentSpec.tracker !== 'campaign' || scope === CAMPAIGN_SCOPE)) {
                        const tracker = this.getComponent(CAMPAIGN_SCOPE, cleanChatId, MULTIHOG_COMPONENTS.TRACKER);
                        if (tracker.revision !== expectedTrackerRevision) throw new MultihogRevisionConflictError(expectedTrackerRevision, tracker.revision);
                        components.tracker = tracker;
                        inputRevisions.tracker = tracker.revision;
                    }
                    if (intentSpec.visual) {
                        const visual = this.getStoredComponent(CAMPAIGN_SCOPE, cleanChatId, MULTIHOG_COMPONENTS.VISUAL);
                        if (visual.revision !== expectedVisualRevision) throw new MultihogRevisionConflictError(expectedVisualRevision, visual.revision);
                        components.visual = visual;
                        inputRevisions.visual = visual.revision;
                    }
                    if (intentSpec.companion && (intentSpec.companion !== 'campaign' || scope === CAMPAIGN_SCOPE)) {
                        this.#assertCampaignIdle(cleanChatId);
                        const companion = this.getComponent(CAMPAIGN_SCOPE, cleanChatId, MULTIHOG_COMPONENTS.COMPANION);
                        if (companion.revision !== expectedCompanionRevision) throw new MultihogRevisionConflictError(expectedCompanionRevision, companion.revision);
                        components.companion = companion;
                    }
                    payload = intentSpec.build(intent, values, main, { database: this.database, userRoot: this.userRoot,
                        scope, chatId: cleanChatId, components, inputRevisions });
                    validateUtilityPayload(payload.messages, payload.tools, payload.policy);
                }
                const profileSnapshot = profileRow(profile);
                const runId = crypto.randomUUID();
                if (intentSpec?.companion && scope === CAMPAIGN_SCOPE) {
                    appendCompanionTranscript(this.database, { chatId: cleanChatId, expectedRevision: expectedCompanionRevision,
                        message: { role: 'user', content: intent.text.trim() }, mutationId, now });
                }
                this.database.prepare(`INSERT INTO multihog_utility_runs(
                    id, caller_id, purpose, scope_type, scope_id, chat_id, status,
                    profile_id, profile_revision, profile_snapshot_json, messages_json, tools_json,
                    policy_json, input_revisions_json, attempt_count, mutation_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
                    .run(runId, cleanCallerId, cleanPurpose, scope,
                        scope === GLOBAL_SCOPE ? GLOBAL_SCOPE_ID : cleanChatId, cleanChatId,
                        profile.id, Number(profile.revision), serialize(profileSnapshot), serialize(payload.messages),
                        serialize(payload.tools), serialize(payload.policy), serialize(inputRevisions), mutationId, now, now);
                this.#pruneUtilityRunsWithinTransaction(now);
                return { runId, status: 'queued', callerId: cleanCallerId, purpose: cleanPurpose,
                    scope, scopeId: scope === GLOBAL_SCOPE ? GLOBAL_SCOPE_ID : cleanChatId,
                    inputRevisions };
            },
        });
    }

    getActiveCompanionRun(chatId) {
        const row = this.database.prepare(`SELECT id FROM multihog_utility_runs
            WHERE chat_id = ? AND caller_id = 'companion-turn'
              AND status IN ('queued', 'running', 'waiting_retry', 'failed')
            ORDER BY created_at DESC, id DESC LIMIT 1`).get(String(chatId || ''));
        return row ? this.getUtilityRun(row.id) : null;
    }

    getUtilityRun(runId) {
        const row = this.database.prepare('SELECT * FROM multihog_utility_runs WHERE id = ?')
            .get(String(runId || ''));
        if (!row) throw new MultihogStateError('Utility generation run not found.', 'UTILITY_RUN_NOT_FOUND', 404);
        return { ...utilityRow(row), providerAccounting: readProviderAccounting(this.database, 'utility', row.id) };
    }

    recordProviderAccounting(context, event) {
        return recordProviderAccounting(this, context, event);
    }

    advanceCompanionRun({ runId, leaseToken, progress, delay = 0 }) {
        return commitGenerationMutation(this, { mutationId: `companion-step:${runId}:${leaseToken}`,
            request: { action: 'companion.advance', runId, progress, delay }, apply: () => {
                saveCompanionProgress(this.database, { runId, leaseToken, progress, delay });
                return { runId, status: 'queued' };
            } });
    }

    completeCompanionRun({ runId, leaseToken, content, progress }) {
        return commitGenerationMutation(this, { mutationId: `companion-finish:${runId}:${leaseToken}`,
            request: { action: 'companion.finish', runId, content, progress }, apply: () =>
                finishCompanionRun(this.database, { runId, leaseToken, content, progress, mutationId: `companion-finish:${runId}` }) });
    }

    claimNextUtilityRun({ leaseMs = 3 * 60 * 1_000 } = {}) {
        const now = Date.now();
        const ready = this.database.prepare(`SELECT id FROM multihog_utility_runs
            WHERE status IN ('queued', 'waiting_retry')
              AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            ORDER BY created_at, id LIMIT 1`);
        const expired = this.database.prepare(`SELECT id FROM multihog_utility_runs
            WHERE status = 'running' AND lease_expires_at <= ? LIMIT 1`).get(now);
        if (!expired && !ready.get(now)) return null;
        const result = commitGenerationMutation(this, {
            mutationId: `utility-claim:${crypto.randomUUID()}`,
            request: { action: 'utility.claim', leaseMs },
            apply: () => {
                const expiredRuns = this.database.prepare(`SELECT * FROM multihog_utility_runs
                    WHERE status = 'running' AND lease_expires_at <= ?`).all(now);
                for (const run of expiredRuns) {
                    cancelExpiredProviderAccounting(this.database, { utilityRunId: run.id, now });
                    this.#failUtilityWithinTransaction(run, {
                        code: 'UTILITY_LEASE_EXPIRED',
                        message: 'The utility worker did not finish before its lease expired.',
                    }, now);
                }
                const selected = ready.get(now);
                if (!selected) return null;
                const leaseToken = crypto.randomUUID();
                const attempt = Number(this.database.prepare('SELECT attempt_count FROM multihog_utility_runs WHERE id = ?')
                    .get(selected.id).attempt_count) + 1;
                this.database.prepare(`UPDATE multihog_utility_runs SET status = 'running', attempt_count = ?,
                    lease_token = ?, lease_expires_at = ?, next_attempt_at = NULL, error_json = NULL, updated_at = ?
                    WHERE id = ?`).run(attempt, leaseToken, now + Math.max(1_000, Number(leaseMs) || 180_000), now, selected.id);
                return { runId: selected.id, leaseToken };
            },
        });
        return result ? { ...this.getUtilityRun(result.runId), leaseToken: result.leaseToken } : null;
    }

    #failUtilityWithinTransaction(run, error, now) {
        if (Number(run.attempt_count) < 4) {
            const delay = RETRY_DELAYS_MS[Math.max(0, Number(run.attempt_count) - 1)] ?? RETRY_DELAYS_MS.at(-1);
            this.database.prepare(`UPDATE multihog_utility_runs SET status = 'waiting_retry', error_json = ?,
                next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`)
                .run(serialize(error), now + delay, now, run.id);
        } else {
            this.database.prepare(`UPDATE multihog_utility_runs SET status = 'failed', error_json = ?,
                lease_token = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ? WHERE id = ?`)
                .run(serialize(error), now, now, run.id);
        }
    }

    renewUtilityLease({ runId, leaseToken, leaseMs = 180_000 }) {
        const now = Date.now();
        return commitGenerationMutation(this, {
            mutationId: `utility-lease:${crypto.randomUUID()}`,
            request: { action: 'utility.renew', runId, leaseToken, leaseMs },
            apply: () => {
                const run = this.database.prepare('SELECT * FROM multihog_utility_runs WHERE id = ?').get(String(runId || ''));
                if (!run) throw new MultihogStateError('Utility generation run not found.', 'UTILITY_RUN_NOT_FOUND', 404);
                if (run.status !== 'running' || run.lease_token !== leaseToken || Number(run.lease_expires_at) <= now) {
                    throw new MultihogStateError('Utility generation lease is no longer valid.', 'UTILITY_LEASE_CONFLICT', 409);
                }
                const leaseExpiresAt = now + Math.max(1_000, Number(leaseMs) || 180_000);
                this.database.prepare('UPDATE multihog_utility_runs SET lease_expires_at = ?, updated_at = ? WHERE id = ?')
                    .run(leaseExpiresAt, now, run.id);
                return { runId: run.id, leaseExpiresAt };
            },
        });
    }

    completeUtilityRun({ runId, leaseToken, output = null, error = null }) {
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId: `utility-complete:${runId}:${leaseToken}`,
            request: { action: 'utility.complete', runId, leaseToken, output, error },
            apply: () => {
                const run = this.database.prepare('SELECT * FROM multihog_utility_runs WHERE id = ?')
                    .get(String(runId || ''));
                if (!run) throw new MultihogStateError('Utility generation run not found.', 'UTILITY_RUN_NOT_FOUND', 404);
                if (run.status !== 'running' || run.lease_token !== leaseToken || Number(run.lease_expires_at) <= now) {
                    throw new MultihogStateError('Utility generation lease is no longer valid.',
                        'UTILITY_LEASE_CONFLICT', 409);
                }
                if (error) this.#failUtilityWithinTransaction(run, error, now);
                else this.database.prepare(`UPDATE multihog_utility_runs SET status = 'succeeded', output_json = ?,
                    error_json = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
                    WHERE id = ?`).run(serialize(output), now, now, run.id);
                this.#pruneUtilityRunsWithinTransaction(now);
                return { runId: run.id };
            },
        });
        return this.getUtilityRun(result.runId);
    }

    abortUtilityRun({ runId, mutationId }) {
        if (!mutationId) throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId,
            request: { action: 'utility.abort', runId },
            apply: () => {
                const run = this.database.prepare('SELECT * FROM multihog_utility_runs WHERE id = ?')
                    .get(String(runId || ''));
                if (!run) throw new MultihogStateError('Utility generation run not found.', 'UTILITY_RUN_NOT_FOUND', 404);
                if (['succeeded', 'cancelled'].includes(run.status) || (run.status === 'failed' && run.caller_id !== 'companion-turn')) return { runId: run.id, aborted: false };
                const childJobIds = [];
                if (run.caller_id === 'companion-turn') {
                    const childRunId = parse(run.output_json, {})?.childRunId;
                    if (childRunId) {
                        childJobIds.push(...this.database.prepare(`SELECT id FROM multihog_generation_jobs WHERE run_id = ?
                            AND status NOT IN ('succeeded', 'waived', 'cancelled')`).all(childRunId).map(job => job.id));
                        this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'cancelled', lease_token = NULL,
                            lease_expires_at = NULL, next_attempt_at = NULL, completed_at = ?, updated_at = ?
                            WHERE run_id = ? AND status NOT IN ('succeeded', 'waived', 'cancelled')`).run(now, now, childRunId);
                        this.database.prepare(`UPDATE multihog_generation_runs SET status = 'aborted', updated_at = ?
                            WHERE id = ? AND status <> 'finalized'`).run(now, childRunId);
                    }
                }
                this.database.prepare(`UPDATE multihog_utility_runs SET status = 'cancelled', next_attempt_at = NULL,
                    lease_token = NULL, lease_expires_at = NULL,
                    messages_json = CASE WHEN caller_id = 'companion-turn' THEN '[]' ELSE messages_json END,
                    tools_json = CASE WHEN caller_id = 'companion-turn' THEN '[]' ELSE tools_json END,
                    policy_json = CASE WHEN caller_id = 'companion-turn' THEN '{}' ELSE policy_json END,
                    output_json = CASE WHEN caller_id = 'companion-turn' THEN ? ELSE output_json END,
                    updated_at = ?, completed_at = ? WHERE id = ?`)
                    .run(serialize({ actions: parse(run.output_json, {})?.results || [] }), now, now, run.id);
                return { runId: run.id, aborted: true, childJobIds };
            },
        });
        return { ...result, run: this.getUtilityRun(result.runId) };
    }

    retryUtilityRun({ runId, mutationId }) {
        if (!mutationId) throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId,
            request: { action: 'utility.retry', runId },
            apply: () => {
                const run = this.database.prepare('SELECT * FROM multihog_utility_runs WHERE id = ?')
                    .get(String(runId || ''));
                if (!run) throw new MultihogStateError('Utility generation run not found.', 'UTILITY_RUN_NOT_FOUND', 404);
                if (run.status !== 'failed') {
                    throw new MultihogStateError('Only a failed utility run can be retried.', 'UTILITY_RETRY_CONFLICT', 409);
                }
                if (run.caller_id === 'companion-turn') {
                    const progress = parse(run.output_json, {});
                    if (progress?.childRunId) {
                        this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'queued', attempt_count = 0,
                            next_attempt_at = NULL, lease_token = NULL, lease_expires_at = NULL, error_json = NULL,
                            completed_at = NULL, updated_at = ? WHERE run_id = ? AND status = 'failed'`).run(now, progress.childRunId);
                        this.database.prepare(`UPDATE multihog_generation_runs SET status = 'streaming', error_json = NULL,
                            updated_at = ? WHERE id = ? AND status = 'barrier_failed'`).run(now, progress.childRunId);
                    }
                }
                this.database.prepare(`UPDATE multihog_utility_runs SET status = 'queued', attempt_count = 0,
                    next_attempt_at = NULL, lease_token = NULL, lease_expires_at = NULL, error_json = NULL,
                    output_json = CASE WHEN caller_id = 'companion-turn' THEN output_json ELSE NULL END,
                    completed_at = NULL, updated_at = ? WHERE id = ?`).run(now, run.id);
                return { runId: run.id, retried: true };
            },
        });
        return { ...result, run: this.getUtilityRun(result.runId) };
    }

    #pruneUtilityRunsWithinTransaction(now) {
        this.database.prepare(`DELETE FROM multihog_utility_runs
            WHERE status IN ('succeeded', 'failed', 'cancelled') AND completed_at < ?`)
            .run(now - UTILITY_RETENTION_MS);
        this.database.prepare(`DELETE FROM multihog_utility_runs WHERE id IN (
            SELECT id FROM multihog_utility_runs
            WHERE status IN ('succeeded', 'failed', 'cancelled')
            ORDER BY completed_at DESC, id DESC LIMIT -1 OFFSET ?
        )`).run(MAX_UTILITY_RUNS);
    }

    /** Only unresolved Narrator turns are reconnectable; utility and image jobs have their own lanes. */
    getActiveGenerationRun(chatId) {
        const row = this.database.prepare(`SELECT id FROM multihog_generation_runs
            WHERE chat_id = ? AND status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed')
            ORDER BY created_at DESC, id DESC LIMIT 1`).get(String(chatId || ''));
        return row ? this.getGenerationRun(row.id) : null;
    }

    getGenerationRun(runId) {
        const run = this.database.prepare('SELECT * FROM multihog_generation_runs WHERE id = ?').get(String(runId || ''));
        if (!run) throw new MultihogStateError('Generation run not found.', 'GENERATION_RUN_NOT_FOUND', 404);
        const assistant = run.assistant_message_id
            ? this.database.prepare(`SELECT message_id, revision, payload_json FROM chat_messages
                WHERE chat_id = ? AND message_id = ?`).get(run.chat_id, run.assistant_message_id)
            : null;
        const jobs = this.database.prepare(`SELECT * FROM multihog_generation_jobs
            WHERE run_id = ? ORDER BY created_at, id`).all(run.id).map(row => ({
            id: row.id, runId: row.run_id, chatId: row.chat_id, kind: row.kind,
            required: Boolean(row.required), status: row.status, dependencies: parse(row.dependencies_json, []),
            inputRevisions: parse(row.input_revisions_json, {}), payload: parse(row.payload_json, {}),
            output: parse(row.output_json, null), attempts: Number(row.attempt_count),
            nextAttemptAt: row.next_attempt_at == null ? null : Number(row.next_attempt_at),
            error: parse(row.error_json, null), completedAt: row.completed_at == null ? null : Number(row.completed_at),
        }));
        const draft = this.#generationDraft(run.draft_id);
        const draftInterrupts = Array.isArray(draft?.payload?.interruptMessages) ? draft.payload.interruptMessages : null;
        const committedInterrupts = !draftInterrupts && run.selected_variant_id
            ? this.database.prepare(`SELECT message_id, payload_json FROM chat_messages
                WHERE chat_id = ? AND message_id <> ? AND json_extract(payload_json, '$.extra.source_run_id') = ?
                ORDER BY ordinal`).all(run.chat_id, run.assistant_message_id || '', run.id).map(row => ({
                message_id: row.message_id,
                ...parse(row.payload_json, {}),
            }))
            : null;
        const interruptMessages = draftInterrupts?.length ? draftInterrupts
            : committedInterrupts?.length ? committedInterrupts : undefined;
        return {
            id: run.id, chatId: run.chat_id, userMessageId: run.user_message_id,
            providerAccounting: readProviderAccounting(this.database, 'generation', run.id),
            mode: parse(run.prompt_snapshot_json, {}).mode || 'append',
            assistantMessageId: run.assistant_message_id, selectedVariantId: run.selected_variant_id,
            status: run.status, profile: parse(run.profile_snapshot_json, {}),
            promptSnapshot: parse(run.prompt_snapshot_json, {}), inputRevisions: parse(run.input_revisions_json, {}),
            activity: this.database.prepare(`SELECT sequence, committed_at, payload_json FROM multihog_lifecycle_events
                WHERE chat_id = ? AND generation_id = ? AND event_type = 'generation:activity'
                ORDER BY sequence DESC LIMIT 96`).all(run.chat_id, run.id).reverse().map(row => ({
                ...parse(row.payload_json, {}), sequence: Number(row.sequence), timestamp: Number(row.committed_at),
            })),
            draftId: run.draft_id, error: parse(run.error_json, null), createdAt: Number(run.created_at),
            updatedAt: Number(run.updated_at), finalizedAt: run.finalized_at == null ? null : Number(run.finalized_at), jobs,
            assistantMessage: assistant ? {
                messageId: assistant.message_id,
                revision: Number(assistant.revision),
                payload: parse(assistant.payload_json, {}),
            } : null,
            draft,
            ...(interruptMessages ? { interruptMessages } : {}),
        };
    }

    #generationDraft(draftId) {
        if (!draftId) return null;
        const row = this.database.prepare(`SELECT draft_id, draft_revision, payload_json FROM chat_stream_drafts
            WHERE draft_id = ?`).get(draftId);
        return row ? {
            id: row.draft_id,
            revision: Number(row.draft_revision),
            payload: parse(row.payload_json, {}),
        } : null;
    }

    getJobsStatus({ chatId = null } = {}) {
        const rows = chatId
            ? this.database.prepare(`SELECT * FROM multihog_generation_jobs WHERE chat_id = ? ORDER BY created_at`).all(chatId)
            : this.database.prepare(`SELECT * FROM multihog_generation_jobs
                WHERE status NOT IN ('succeeded', 'waived', 'cancelled') ORDER BY created_at`).all();
        const jobs = rows.map(row => ({ id: row.id, runId: row.run_id, chatId: row.chat_id, kind: row.kind,
            required: Boolean(row.required), status: row.status, attempts: Number(row.attempt_count),
            nextAttemptAt: row.next_attempt_at == null ? null : Number(row.next_attempt_at), error: parse(row.error_json, null) }));
        const failed = jobs.filter(job => job.required && job.status === 'failed');
        const pending = jobs.filter(job => job.required
            && ['queued', 'running', 'waiting_retry', 'awaiting_client_tool'].includes(job.status));
        return { jobs, failed, requiredPending: pending.length, generationReady: !failed.length && !pending.length };
    }

    #generationInputRevisions(chatId, profileRevision = 0) {
        const actual = { chat: Number(this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL')
            .get(chatId)?.revision || 0), profile: Number(profileRevision || 0) };
        for (const component of Object.values(MULTIHOG_COMPONENTS)) actual[component] = 0;
        const components = this.database.prepare(`SELECT component_name, revision FROM multihog_components
            WHERE (scope_type = 'global' AND scope_id = 'current')
               OR (scope_type = 'campaign' AND scope_id = ?)`).all(chatId);
        for (const row of components) actual[row.component_name] = Number(row.revision);
        const config = this.database.prepare(`SELECT payload FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
        const scopeId = String(parse(config?.payload, {})?.lorebookScopeId || chatId);
        actual.loreScope = Number(this.database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0);
        return { revisions: actual, scopeId };
    }

    completePrePromptContextJob({ jobId, leaseToken }) {
        const job = this.database.prepare(`SELECT * FROM multihog_generation_jobs
            WHERE id = ? AND kind = 'pre-prompt-context'`).get(String(jobId || ''));
        if (!job) throw new MultihogStateError('Pre-prompt context job not found.', 'GENERATION_JOB_NOT_FOUND', 404);
        const expected = parse(job.input_revisions_json, {});
        const run = this.database.prepare('SELECT profile_snapshot_json FROM multihog_generation_runs WHERE id = ?').get(job.run_id);
        const profile = parse(run?.profile_snapshot_json, {});
        const { revisions: actual, scopeId } = this.#generationInputRevisions(job.chat_id, profile.revision);
        if (serialize(actual) !== serialize(expected)) {
            throw new MultihogStateError('Generation inputs changed before prompt construction.',
                'GENERATION_INPUT_REVISION_CONFLICT', 409, { expected, actual });
        }
        return this.completeJob({ jobId, leaseToken, output: { inputRevisions: actual, scopeId }, validated: true });
    }

    completeRebuildContextJob({ jobId, leaseToken }) {
        const now = Date.now();
        return commitGenerationMutation(this, { mutationId: `rebuild-context:${jobId}:${leaseToken}`,
            request: { action: 'rebuild-context', jobId, leaseToken }, apply: () => {
                const job = this.database.prepare(`SELECT * FROM multihog_generation_jobs
                    WHERE id = ? AND kind = 'derived-rebuild-context'`).get(jobId);
                if (!job || job.status !== 'running' || job.lease_token !== leaseToken || Number(job.lease_expires_at) <= now) {
                    throw new MultihogStateError('Rebuild job lease is no longer valid.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
                }
                const run = this.getGenerationRun(job.run_id);
                const target = parse(job.payload_json, {}).rebuild;
                const selected = this.database.prepare('SELECT variant_id FROM multihog_variant_selection WHERE message_id = ?')
                    .get(target?.throughMessageId)?.variant_id;
                if (run.mode !== 'rebuild' || !target || selected !== target.variantId) {
                    throw new MultihogStateError('The rebuild variant changed.', 'REBUILD_TARGET_CONFLICT', 409);
                }
                // Replay executors read committed configuration directly. Only keyword
                // activation needs this scope reference; do not duplicate all prompts per turn.
                const campaign = this.getComponent(CAMPAIGN_SCOPE, run.chatId, MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG);
                const components = { [MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG]: {
                    revision: campaign.revision, value: { lorebookScopeId: campaign.value.lorebookScopeId },
                } };
                const inputRevisions = this.#generationInputRevisions(run.chatId, run.profile?.revision).revisions;
                const snapshot = { components, inputRevisions };
                this.database.prepare(`UPDATE multihog_generation_jobs SET input_revisions_json = ? WHERE run_id = ?
                    AND json_extract(payload_json, '$.contextJobId') = ?`).run(serialize(inputRevisions), run.id, job.id);
                this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'succeeded', output_json = ?,
                    lease_token = NULL, lease_expires_at = NULL, completed_at = ?, updated_at = ? WHERE id = ?`)
                    .run(serialize({ snapshot }), now, now, job.id);
                return { runId: run.id, inputRevisions };
            } });
    }

    completePromptSnapshotJob({ jobId, leaseToken }) {
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId: `prompt-snapshot:${jobId}:${leaseToken}`,
            request: { action: 'prompt-snapshot', jobId, leaseToken }, apply: () => {
                const job = this.database.prepare(`SELECT * FROM multihog_generation_jobs
                WHERE id = ? AND kind = 'prompt-snapshot'`).get(String(jobId || ''));
                if (!job) throw new MultihogStateError('Prompt snapshot job not found.', 'GENERATION_JOB_NOT_FOUND', 404);
                if (job.status !== 'running' || job.lease_token !== leaseToken || Number(job.lease_expires_at) <= now) {
                    throw new MultihogStateError('Prompt snapshot job lease is no longer valid.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
                }
                const run = this.database.prepare('SELECT * FROM multihog_generation_runs WHERE id = ?').get(job.run_id);
                const chat = this.database.prepare(`SELECT c.*, o.kind AS owner_kind, o.external_key AS owner_external_key,
                o.aliases_json AS owner_aliases_json FROM chats c
                JOIN chat_owners o ON o.id = c.owner_id WHERE c.id = ? AND c.deleted_at IS NULL`).get(job.chat_id);
                if (!run || !chat) throw new MultihogStateError('Generation chat is unavailable.', 'GENERATION_CHAT_NOT_FOUND', 404);
                const expectedInputs = parse(run.input_revisions_json, {});
                const profile = parse(run.profile_snapshot_json, {});
                const actualInputs = this.#generationInputRevisions(chat.id, profile.revision).revisions;
                if (serialize(actualInputs) !== serialize(expectedInputs)) {
                    throw new MultihogStateError('Generation inputs changed before prompt snapshot commit.',
                        'GENERATION_INPUT_REVISION_CONFLICT', 409, { expected: expectedInputs, actual: actualInputs });
                }
                const draft = this.database.prepare(`SELECT base_chat_revision FROM chat_stream_drafts
                WHERE draft_id = ? AND chat_id = ?`).get(run.draft_id, chat.id);
                if (!draft || Number(draft.base_chat_revision) !== Number(chat.revision)) {
                    throw new MultihogStateError('The chat changed after this turn was queued. Reload before generating.',
                        'PROMPT_SNAPSHOT_REVISION_CONFLICT', 409, {
                            expectedRevision: draft ? Number(draft.base_chat_revision) : null,
                            actualRevision: Number(chat.revision),
                        });
                }

                const queuedPrompt = parse(run.prompt_snapshot_json, {});
                const messages = this.database.prepare(`SELECT message_id, ordinal, payload_json, payload_checksum, revision
                FROM chat_messages WHERE chat_id = ? ORDER BY ordinal`).all(chat.id).map(row => ({
                    id: row.message_id,
                    ordinal: Number(row.ordinal),
                    revision: Number(row.revision),
                    checksum: row.payload_checksum,
                    payload: parse(row.payload_json, {}),
                })).filter(row => queuedPrompt.mode !== 'swipe' || row.id !== queuedPrompt.targetMessageId);
                capturePromptAttachments(this.userRoot, messages);
                capturePromptMedia(this.userRoot, messages, profile);
                const componentRows = this.database.prepare(`SELECT scope_type, scope_id, component_name, revision,
                payload, checksum FROM multihog_components
                WHERE (scope_type = 'global' AND scope_id = 'current')
                   OR (scope_type = 'campaign' AND scope_id = ?)
                ORDER BY scope_type, component_name`).all(chat.id);
                const components = {};
                for (const row of componentRows) {
                    components[row.component_name] = {
                        scope: row.scope_type,
                        revision: Number(row.revision),
                        checksum: row.checksum,
                        value: parse(row.payload, {}),
                    };
                }
                const campaignConfig = components[MULTIHOG_COMPONENTS.CAMPAIGN_CONFIG]?.value || {};
                const scopeId = String(campaignConfig.lorebookScopeId || chat.id);
                const scopeRow = this.database.prepare('SELECT state_json, revision FROM scope_state WHERE scope_id = ?').get(scopeId);
                const scopeState = parse(scopeRow?.state_json, {});
                const activeIds = [...new Set([
                    ...(scopeState.activeRouterKeys || []),
                    ...(scopeState.activeWorldKeys || []),
                    ...(scopeState.keywordActivatedKeys || []),
                ].map(value => String(value || '').trim()).filter(Boolean))];
                const activeLore = activeIds.length ? this.database.prepare(`SELECT e.id AS row_id, e.public_id, e.category, e.label,
                e.parent_id, e.content, e.search_keywords, e.revision, l.name AS book_name
                FROM entries e JOIN lorebooks l ON l.id = e.lorebook_id
                JOIN scope_books sb ON sb.lorebook_id = l.id
                WHERE sb.scope_id = ? AND e.public_id IN (${activeIds.map(() => '?').join(',')})
                ORDER BY e.public_id COLLATE NOCASE`).all(scopeId, ...activeIds).map(row => {
                    const fields = readEntryFields(this.database, row.row_id);
                    return {
                        id: row.public_id,
                        category: row.category,
                        label: row.category === 'LOC' ? buildLocationPath(this.database, row) : row.label,
                        fields,
                        content: formatEntityBody(fields, row.content),
                        chronicle: row.content,
                        keywords: row.search_keywords,
                        revision: Number(row.revision),
                        book: row.book_name,
                    };
                }) : [];
                const scopedMaps = {};
                if (this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'map_sites'").get()) {
                    const mapRows = this.database.prepare(`SELECT e.id AS row_id, e.public_id, e.label FROM map_sites m
                        JOIN entries e ON e.id = m.entry_id JOIN scope_books sb ON sb.lorebook_id = e.lorebook_id
                        WHERE sb.scope_id = ? AND e.category = 'LOC'
                        AND coalesce(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') <> 'true'
                        ORDER BY e.id`).all(scopeId);
                    if (mapRows.length) {
                        const locEntries = this.database.prepare(`SELECT e.id, e.public_id, e.category, e.label, e.parent_id, e.content FROM entries e
                            JOIN scope_books sb ON sb.lorebook_id = e.lorebook_id
                            WHERE sb.scope_id = ? AND e.category = 'LOC'
                            AND coalesce(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') <> 'true'
                            ORDER BY e.id`).all(scopeId).map(loc => ({
                            ...loc,
                            path: buildLocationPath(this.database, loc),
                        }));
                        for (const row of mapRows) {
                            const stored = readStoredMap(this.database, row.row_id);
                            if (!stored?.document) continue;
                            const siteRoot = stored.document.site || buildLocationPath(this.database, row.row_id) || row.label;
                            const descendants = descendantEntryRowIds(this.database, row.row_id);
                            scopedMaps[normalizeDungeonLabel(siteRoot)] = {
                                siteRoot,
                                entryId: row.public_id,
                                document: stored.document,
                                locationEntries: locEntries
                                    .filter(loc => descendants.has(Number(loc.id))
                                        || loc.path === siteRoot || loc.path.startsWith(`${siteRoot} :: `))
                                    .map(loc => ({ id: loc.public_id, label: loc.path,
                                        content: formatEntityBody(readEntryFields(this.database, loc.id), loc.content) })),
                                statusLog: [],
                            };
                        }
                    }
                }
                const sources = loadPromptSources({ userRoot: this.userRoot, chat, database: this.database, components });
                const snapshotDraft = {
                    version: 1,
                    runId: run.id,
                    mode: queuedPrompt.mode || 'append',
                    targetMessageId: queuedPrompt.targetMessageId || null,
                    ...(queuedPrompt.narratorName ? { narratorName: queuedPrompt.narratorName } : {}),
                    ...(queuedPrompt.skipWIAN ? { skipWIAN: true } : {}),
                    ...(queuedPrompt.instruction ? { instruction: queuedPrompt.instruction } : {}),
                    ...(queuedPrompt.continuationPrefix !== undefined ? { continuationPrefix: queuedPrompt.continuationPrefix } : {}),
                    capturedAt: now,
                    inputRevisions: parse(run.input_revisions_json, {}),
                    profile,
                    chat: {
                        id: chat.id,
                        revision: Number(chat.revision),
                        displayName: chat.display_name,
                        metadata: parse(chat.metadata_json, {}),
                        owner: {
                            id: chat.owner_id,
                            kind: chat.owner_kind,
                            externalKey: chat.owner_external_key,
                            aliases: parse(chat.owner_aliases_json, []),
                        },
                        messages,
                    },
                    components,
                    lore: {
                        scopeId,
                        revision: Number(scopeRow?.revision || 0),
                        activeIds,
                        activeRouterKeys: scopeState.activeRouterKeys || [],
                        activeWorldKeys: scopeState.activeWorldKeys || [],
                        keywordActivatedKeys: scopeState.keywordActivatedKeys || [],
                        activeEntries: activeLore,
                        ...(Object.keys(scopedMaps).length ? { maps: scopedMaps } : {}),
                    },
                    ...sources,
                    ...(queuedPrompt.groupSpeaker ? { groupSpeaker: queuedPrompt.groupSpeaker, character: queuedPrompt.groupSpeaker.character } : {}),
                    ...(queuedPrompt.groupVariantName ? { groupVariantName: queuedPrompt.groupVariantName } : {}),
                };
                const composed = composePromptContributions(snapshotDraft, { now });
                snapshotDraft.contributions = composed.contributions;
                snapshotDraft.rng = composed.rng;
                snapshotDraft.diceTools = buildDiceToolDefinitions(resolvePromptSettings(composed.settings));
                snapshotDraft.accounting = measurePromptSnapshot(snapshotDraft);
                const promptSnapshot = { ...snapshotDraft, checksum: checksum(snapshotDraft) };
                this.database.prepare(`UPDATE multihog_generation_runs SET prompt_snapshot_json = ?, updated_at = ?
                WHERE id = ?`).run(serialize(promptSnapshot), now, run.id);
                this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'succeeded', output_json = ?,
                error_json = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
                WHERE id = ?`).run(serialize({ checksum: promptSnapshot.checksum }), now, now, job.id);
                this.database.prepare(`INSERT INTO multihog_lifecycle_events(
                event_type, chat_id, generation_id, chat_revision, component_revisions_json,
                mutation_id, payload_json, committed_at
            ) VALUES ('prompt:snapshot-committed', ?, ?, ?, ?, ?, ?, ?)`).run(
                    chat.id,
                    run.id,
                    Number(chat.revision),
                    serialize(Object.fromEntries(componentRows.map(row => [row.component_name, Number(row.revision)]))),
                    `prompt-snapshot:${job.id}`,
                    serialize({ jobId: job.id, checksum: promptSnapshot.checksum }),
                    now,
                );
                return { jobId: job.id, runId: run.id, checksum: promptSnapshot.checksum };
            } });
        return { ...result, snapshot: this.getGenerationRun(result.runId).promptSnapshot };
    }

    claimNextJob({ leaseMs = 30_000, kinds = null } = {}) {
        const now = Date.now();
        const selectedKinds = Array.isArray(kinds)
            ? [...new Set(kinds.map(value => String(value || '').trim()).filter(Boolean))]
            : null;
        if (Array.isArray(selectedKinds) && !selectedKinds.length) return null;
        const kindFilter = selectedKinds ? `AND j.kind IN (${selectedKinds.map(() => '?').join(',')})` : '';
        const ready = this.database.prepare(`SELECT j.* FROM multihog_generation_jobs j
                WHERE j.status IN ('queued', 'waiting_retry')
                  AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?)
                  ${kindFilter}
                  AND EXISTS (
                    SELECT 1 FROM multihog_generation_runs r
                    WHERE r.id = j.run_id AND r.status != 'aborted'
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM json_each(j.dependencies_json) dep
                    LEFT JOIN multihog_generation_jobs parent ON parent.id = dep.value
                    WHERE parent.id IS NULL OR parent.status NOT IN ('succeeded', 'waived')
                  )
                ORDER BY j.created_at, j.id LIMIT 1`);
        // Idle polls must not write receipts, recovery frames or WAL pages.
        const expired = this.database.prepare(`SELECT id FROM multihog_generation_jobs
            WHERE status = 'running' AND lease_expires_at <= ? LIMIT 1`).get(now);
        if (!expired && !ready.get(now, ...(selectedKinds || []))) return null;
        const result = commitGenerationMutation(this, {
            mutationId: `job-claim:${crypto.randomUUID()}`,
            request: { action: 'job.claim', kinds: selectedKinds, leaseMs }, apply: () => {
                const expiredJobs = this.database.prepare(`SELECT * FROM multihog_generation_jobs
                WHERE status = 'running' AND lease_expires_at <= ?`).all(now);
                for (const job of expiredJobs) {
                    cancelExpiredProviderAccounting(this.database, { jobId: job.id, now });
                    this.#failJobWithinTransaction(job, { code: 'GENERATION_JOB_LEASE_EXPIRED',
                        message: 'The worker did not finish before its lease expired.' }, now);
                }
                const row = ready.get(now, ...(selectedKinds || []));
                if (!row) return null;
                const leaseToken = crypto.randomUUID();
                const attempt = Number(row.attempt_count) + 1;
                this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'running', attempt_count = ?,
                lease_token = ?, lease_expires_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?`)
                    .run(attempt, leaseToken, now + Math.max(1_000, Number(leaseMs) || 30_000), now, row.id);
                if (row.kind === 'narrator') {
                    this.database.prepare(`UPDATE multihog_generation_runs SET status = 'streaming', updated_at = ? WHERE id = ?`)
                        .run(now, row.run_id);
                }
                return { id: row.id, runId: row.run_id, leaseToken };
            } });
        return result ? { ...this.getGenerationRun(result.runId).jobs.find(job => job.id === result.id),
            leaseToken: result.leaseToken } : null;
    }

    #failJobWithinTransaction(job, error, now) {
        // A standalone skeleton task must release the campaign so the user can supply a source.
        const missingSkeletonSource = job.kind === 'world-progression' && error.code === 'WORLD_SKELETON_SOURCE_REQUIRED';
        const retrying = Number(job.attempt_count) < 4 && !NON_RETRYABLE_GENERATION_ERRORS.has(error?.code);
        if (retrying) {
            const delay = RETRY_DELAYS_MS[Math.max(0, Number(job.attempt_count) - 1)] ?? RETRY_DELAYS_MS.at(-1);
            this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'waiting_retry', error_json = ?,
                next_attempt_at = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`)
                .run(serialize(error), now + delay, now, job.id);
        } else {
            this.database.prepare(`UPDATE multihog_generation_jobs SET status = ?, error_json = ?,
                lease_token = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ? WHERE id = ?`)
                .run(missingSkeletonSource ? 'cancelled' : 'failed', serialize(error), now, now, job.id);
            if (job.required) {
                this.database.prepare(`UPDATE multihog_generation_runs SET status = ?, error_json = ?,
                    updated_at = ? WHERE id = ?`).run(missingSkeletonSource ? 'failed' : 'barrier_failed',
                    serialize(missingSkeletonSource ? error : { code: 'TURN_BARRIER_FAILED', jobId: job.id }), now, job.run_id);
            }
        }
        if (job.kind === 'map-updater' && error?.code === 'REVISION_CONFLICT') {
            this.#recordRunLifecycle(job.run_id, 'generation:activity', `map-updater-conflict:${job.id}:${job.attempt_count}`,
                { jobId: job.id, attempt: Number(job.attempt_count), source: 'map-updater',
                    stage: retrying ? 'revision-retry' : 'revision-failed' }, now);
        }
        if (job.kind === 'lorebook-agent' || job.kind === 'lorebook-cleanup') {
            this.#recordRunLifecycle(job.run_id, 'generation:activity', `lorebook-attempt-failed:${job.id}:${crypto.randomUUID()}`,
                { jobId: job.id, attempt: Number(job.attempt_count), source: job.kind,
                    stage: retrying ? 'attempt-retry' : 'attempt-failed', code: error.code,
                    ...(error.validation ? { validation: error.validation } : {}) }, now);
        }
    }

    completeJob({ jobId, leaseToken, output = null, error = null, validated = false, componentWrites = [], scopeWrite = null,
        loreWrite = null, loreRepository = null, componentChecks = [], loreChecks = null }) {
        if (!Array.isArray(componentChecks) || componentChecks.length > 7
            || new Set(componentChecks.map(check => check?.component)).size !== componentChecks.length
            || componentChecks.some(check => !Object.values(MULTIHOG_COMPONENTS).includes(check?.component)
                || check.component === MULTIHOG_COMPONENTS.GLOBAL_CONFIG
                || !Number.isInteger(check.expectedRevision) || check.expectedRevision < 0)
            || (loreChecks && (!Number.isInteger(loreChecks.expectedScopeRevision) || loreChecks.expectedScopeRevision < 0
                || !loreChecks.expectedBookRevisions || typeof loreChecks.expectedBookRevisions !== 'object'
                || Array.isArray(loreChecks.expectedBookRevisions)
                || Object.keys(loreChecks.expectedBookRevisions).length > 64
                || (loreChecks.expectedScopeBookIds !== undefined && (!Array.isArray(loreChecks.expectedScopeBookIds)
                    || loreChecks.expectedScopeBookIds.length > 64
                    || new Set(loreChecks.expectedScopeBookIds).size !== loreChecks.expectedScopeBookIds.length
                    || loreChecks.expectedScopeBookIds.some(id => !Number.isSafeInteger(id) || id < 1)))
                || Object.values(loreChecks.expectedBookRevisions).some(revision => !Number.isInteger(revision) || revision < 0)))
            || (error && (componentChecks.length || loreChecks))) {
            throw new MultihogStateError('Job input checks must contain bounded inspected revisions.', 'INVALID_JOB_INPUT_CHECKS', 400);
        }
        if (!Array.isArray(componentWrites) || componentWrites.length > 7
            || (error && (componentWrites.length || scopeWrite || loreWrite)) || new Set(componentWrites.map(write => write?.component)).size !== componentWrites.length) {
            throw new MultihogStateError('Job component writes must be distinct, bounded and attached to a successful result.',
                'INVALID_JOB_COMPONENT_WRITES', 400);
        }
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId: `job-complete:${jobId}:${leaseToken}`,
            request: { action: 'job.complete', jobId, leaseToken, output, error,
                ...(componentWrites.length ? { componentWrites } : {}), ...(scopeWrite ? { scopeWrite } : {}),
                ...(componentChecks.length ? { componentChecks } : {}), ...(loreChecks ? { loreChecks } : {}),
                ...(loreWrite ? { loreWrite } : {}) }, apply: () => {
                const job = this.database.prepare('SELECT * FROM multihog_generation_jobs WHERE id = ?').get(String(jobId || ''));
                if (!job) throw new MultihogStateError('Generation job not found.', 'GENERATION_JOB_NOT_FOUND', 404);
                if (job.status !== 'running' || job.lease_token !== leaseToken || Number(job.lease_expires_at) <= now) {
                    throw new MultihogStateError('Generation job lease is no longer valid.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
                }
                if (!error && job.kind === 'narrator') {
                    throw new MultihogStateError('Narrator jobs must be finalized with their durable stream draft.',
                        'NARRATOR_FINALIZATION_REQUIRED', 409);
                }
                if (!error && !validated && job.kind === 'prompt-snapshot') {
                    throw new MultihogStateError('Prompt snapshot jobs must commit their validated snapshot.',
                        'PROMPT_SNAPSHOT_REQUIRED', 409);
                }
                if (!error) {
                    const run = this.getGenerationRun(job.run_id);
                    const effectTarget = componentWrites.length || scopeWrite || loreWrite || loreChecks
                        ? getJobGenerationRun(this, run.jobs.find(item => item.id === job.id)) : run;
                    // Read-only dependencies are checked under the same write lock
                    // as acknowledgement, without creating fake writes or undo data.
                    for (const check of componentChecks) {
                        const actual = this.getComponent(CAMPAIGN_SCOPE, job.chat_id, check.component).revision;
                        if (actual !== check.expectedRevision) throw new MultihogRevisionConflictError(check.expectedRevision, actual);
                    }
                    if (loreChecks) {
                        const scopeId = String(effectTarget.promptSnapshot?.components?.['campaign-config']?.value?.lorebookScopeId || job.chat_id);
                        const actual = Number(this.database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0);
                        if (actual !== loreChecks.expectedScopeRevision) throw new MultihogRevisionConflictError(loreChecks.expectedScopeRevision, actual);
                        if (loreChecks.expectedScopeBookIds) {
                            const actualBooks = this.database.prepare('SELECT lorebook_id FROM scope_books WHERE scope_id = ? ORDER BY lorebook_id')
                                .all(scopeId).map(row => Number(row.lorebook_id));
                            const expectedBooks = [...loreChecks.expectedScopeBookIds].sort((a, b) => a - b);
                            if (serialize(actualBooks) !== serialize(expectedBooks)) throw new MultihogStateError(
                                'The inspected lore scope associations changed during generation.', 'REVISION_CONFLICT', 409);
                        }
                        for (const [name, expected] of Object.entries(loreChecks.expectedBookRevisions)) {
                            const book = this.database.prepare(`SELECT b.revision FROM lorebooks b JOIN scope_books s ON s.lorebook_id = b.id
                                WHERE s.scope_id = ? AND b.name = ? COLLATE NOCASE`).get(scopeId, name);
                            if (!book || Number(book.revision) !== expected) {
                                throw new MultihogStateError('An inspected scoped lorebook changed during generation.', 'REVISION_CONFLICT', 409);
                            }
                        }
                    }
                    const evolutionBefore = job.kind === 'map-evolution' && run.mode === 'manual'
                        ? captureEvolutionLeaves(this, job.chat_id, componentWrites, loreWrite?.operations) : null;
                    let loreResult;
                    if (loreWrite) {
                        const requiresExclusiveLore = ['world-progression', 'world-progression-recheck', 'map-architect'].includes(job.kind)
                            || run.promptSnapshot?.manualLorebook?.mode === 'scene';
                        if (!['lorebook-agent', 'lorebook-cleanup', 'world-progression', 'world-progression-recheck', 'map-updater', 'map-evolution', 'map-architect'].includes(job.kind)
                            || !loreRepository || scopeWrite || !Number.isInteger(loreWrite.expectedScopeRevision)) {
                            throw new MultihogStateError('Invalid atomic job lore write.', 'INVALID_JOB_LORE_WRITE', 400);
                        }
                        const scopeId = String(effectTarget.promptSnapshot?.components?.['campaign-config']?.value?.lorebookScopeId || job.chat_id);
                        if (!Array.isArray(loreWrite.operations)) {
                            throw new MultihogStateError('Atomic lore operations must be an array.', 'INVALID_JOB_LORE_WRITE', 400);
                        }
                        const scopedEntry = this.database.prepare(`SELECT (SELECT count(*) FROM scope_books other
                            WHERE other.lorebook_id = e.lorebook_id) AS scope_count FROM entries e JOIN scope_books s
                            ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ? AND e.public_id = ? COLLATE NOCASE`);
                        for (const operation of loreWrite.operations) {
                            const ids = [operation?.id, operation?.survivorId, ...(operation?.targetIds || [])].filter(Boolean);
                            for (const id of ids) {
                                const row = scopedEntry.get(scopeId, id);
                                if (!row || (requiresExclusiveLore
                                    && Number(row.scope_count) !== 1)) {
                                    throw new MultihogStateError('An agent cannot mutate lore outside its exclusive queued scope.',
                                        'JOB_LORE_SCOPE_CONFLICT', 409, { id });
                                }
                            }
                            if (operation?.op === 'create') {
                                const book = this.database.prepare(`SELECT b.id, s.scope_id,
                                    (SELECT count(*) FROM scope_books other WHERE other.lorebook_id = b.id) AS scope_count
                                    FROM lorebooks b LEFT JOIN scope_books s
                                    ON s.lorebook_id = b.id AND s.scope_id = ? WHERE b.name = ? COLLATE NOCASE`).get(scopeId, operation.book);
                                if (book && !book.scope_id) throw new MultihogStateError('The requested book belongs outside this lore scope.',
                                    'JOB_LORE_SCOPE_CONFLICT', 409);
                                if (book && requiresExclusiveLore
                                    && Number(book.scope_count) !== 1) throw new MultihogStateError(
                                    'This agent cannot change a shared destination book.', 'JOB_LORE_SCOPE_CONFLICT', 409);
                            }
                        }
                        loreResult = loreRepository.withTransaction(this.database, view => view.commitEntries({
                            scopeId, mutationId: `job-lore:${job.id}`, operations: loreWrite.operations,
                            scopeState: loreWrite.scopeState, expectedScopeRevision: loreWrite.expectedScopeRevision,
                            expectedBookRevisions: loreWrite.expectedBookRevisions,
                            variantId: effectTarget.selectedVariantId, chatId: job.chat_id,
                        }));
                    }
                    let scopeRevision;
                    if (scopeWrite) {
                        if (job.kind !== 'keyword-activation' || !Number.isInteger(scopeWrite.expectedRevision)
                            || scopeWrite.expectedRevision < 0) {
                            throw new MultihogStateError('Only a keyword activation job may commit its scoped activation state.',
                                'INVALID_JOB_SCOPE_WRITE', 400);
                        }
                        const scopeId = String(effectTarget.promptSnapshot?.components?.['campaign-config']?.value?.lorebookScopeId || job.chat_id);
                        const row = this.database.prepare('SELECT revision, state_json FROM scope_state WHERE scope_id = ?').get(scopeId);
                        const revision = Number(row?.revision || 0);
                        if (revision !== scopeWrite.expectedRevision) throw new MultihogRevisionConflictError(scopeWrite.expectedRevision, revision);
                        const before = parse(row?.state_json, {});
                        const after = sanitizeScopeState(scopeWrite.state);
                        const withoutKeywords = value => Object.fromEntries(Object.entries(value)
                            .filter(([key]) => key !== 'keywordActivatedKeys').sort(([a], [b]) => a.localeCompare(b)));
                        if (serialize(withoutKeywords(before)) !== serialize(withoutKeywords(after))) {
                            throw new MultihogStateError('Keyword activation cannot change other lore scope fields.',
                                'INVALID_JOB_SCOPE_WRITE', 400);
                        }
                        writeScopeStateWithinTransaction(this.database, scopeId, after, now);
                        scopeRevision = revision + 1;
                        recordLoreEffect(this.database, { variantId: effectTarget.selectedVariantId, chatId: job.chat_id,
                            scopeId, scopeBefore: before, scopeAfter: after, now });
                        this.#recordRunLifecycle(job.run_id, 'lore:changed', `job-scope:${job.id}`,
                            { action: 'scope.keyword-activation', scopeId, scopeRevision }, now, effectTarget);
                    }
                    const componentRevisions = {};
                    for (const write of resolveCreatedRelationshipWrites(componentWrites, loreResult, job.kind)) {
                        // Neither chat targets nor variant ownership come from the caller's write envelope.
                        const result = this.#applyComponentWrite({
                            scope: CAMPAIGN_SCOPE, scopeId: job.chat_id, component: write?.component,
                            expectedRevision: write?.expectedRevision, operations: write?.operations,
                            mutationId: `job-component:${job.id}:${write?.component}`,
                            variantId: effectTarget.selectedVariantId,
                        }, now);
                        componentRevisions[result.component] = result.revision;
                    }
                    if (componentRevisions[MULTIHOG_COMPONENTS.TRACKER] && run.promptSnapshot?.manualPlan?.options?.mode === 'character-setup') {
                        this.#recordRunLifecycle(job.run_id, 'character:setup', `character-setup:${job.id}`, {}, now);
                    }
                    const evolutionHistoryId = run.promptSnapshot?.manualEvolution?.historyGroupId || job.id;
                    const evolutionUndoAvailable = evolutionBefore ? recordEvolutionHistory(this, { id: evolutionHistoryId, chatId: job.chat_id,
                        writes: componentWrites, loreOperations: loreWrite?.operations, before: evolutionBefore, now,
                        variantId: effectTarget.selectedVariantId,
                        grouped: Boolean(run.promptSnapshot?.manualEvolution?.historyGroupId) }) : null;
                    const committedOutput = componentWrites.length || scopeWrite || loreWrite ? { ...output,
                        ...(evolutionBefore ? { evolutionUndoAvailable, evolutionHistoryId: evolutionUndoAvailable ? evolutionHistoryId : null } : {}),
                        ...(loreResult ? { changed: loreResult.affectedIds.length > 0, affectedIds: loreResult.affectedIds,
                            created: loreResult.created, revisions: loreResult.revisions,
                            undoAvailable: loreResult.undoAvailable, projection: loreResult.projection } : {}),
                        ...(componentWrites.length ? { componentRevisions } : {}), ...(scopeWrite ? { scopeRevision } : {}) } : output;
                    this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'succeeded', output_json = ?,
                    error_json = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
                    WHERE id = ?`).run(serialize(committedOutput), now, now, job.id);
                    const remaining = Number(this.database.prepare(`SELECT count(*) AS count FROM multihog_generation_jobs
                    WHERE run_id = ? AND required = 1 AND status NOT IN ('succeeded', 'waived', 'cancelled')`).get(job.run_id).count);
                    const runStatus = this.database.prepare('SELECT status FROM multihog_generation_runs WHERE id = ?').get(job.run_id)?.status;
                    if (!remaining && runStatus === 'streaming') {
                        this.database.prepare(`UPDATE multihog_generation_runs SET status = 'finalized', updated_at = ?,
                        finalized_at = ? WHERE id = ?`).run(now, now, job.run_id);
                        this.#recordRunLifecycle(job.run_id, 'turn:barrier-satisfied', `job-complete:${jobId}:${leaseToken}`, {}, now);
                        this.#queueSceneArtWithinTransaction(run, now);
                    }
                } else {
                    this.#failJobWithinTransaction(job, error, now);
                    const failed = this.database.prepare('SELECT status, kind FROM multihog_generation_jobs WHERE id = ?')
                        .get(job.id);
                    if (failed?.kind === 'narrator' && failed.status === 'failed') {
                        this.#recordRunLifecycle(job.run_id, 'generation:failed', `job-complete:${jobId}:${leaseToken}`, error, now);
                    }
                }
                if (['finalized', 'failed'].includes(this.database.prepare('SELECT status FROM multihog_generation_runs WHERE id = ?')
                    .get(job.run_id)?.status)) {
                    this.#maintainGenerationHistoryWithinTransaction(now, job.run_id);
                }
                return { runId: job.run_id };
            } });
        if (loreWrite && loreRepository) loreRepository.reconcileProjections();
        return this.getGenerationRun(result.runId);
    }

    renewJobLease({ jobId, leaseToken, leaseMs = 30_000 }) {
        const now = Date.now();
        return commitGenerationMutation(this, {
            mutationId: `job-lease:${crypto.randomUUID()}`,
            request: { action: 'job.renew', jobId, leaseToken, leaseMs }, apply: () => {
                const job = this.database.prepare('SELECT * FROM multihog_generation_jobs WHERE id = ?').get(String(jobId || ''));
                if (!job) throw new MultihogStateError('Generation job not found.', 'GENERATION_JOB_NOT_FOUND', 404);
                if (job.status !== 'running' || job.lease_token !== leaseToken || Number(job.lease_expires_at) <= now) {
                    throw new MultihogStateError('Generation job lease is no longer valid.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
                }
                const nextExpiry = now + Math.max(1_000, Number(leaseMs) || 30_000);
                this.database.prepare(`UPDATE multihog_generation_jobs SET lease_expires_at = ?, updated_at = ? WHERE id = ?`)
                    .run(nextExpiry, now, job.id);
                return { jobId: job.id, leaseExpiresAt: nextExpiry };
            } });
    }

    #recordRunLifecycle(runId, type, mutationId, payload, now, effectTarget = null) {
        const run = this.database.prepare('SELECT * FROM multihog_generation_runs WHERE id = ?').get(runId);
        if (!run) throw new MultihogStateError('Generation run not found.', 'GENERATION_RUN_NOT_FOUND', 404);
        recordLifecycleEvent(this.database, {
            type, chatId: run.chat_id, generationId: run.id,
            messageId: effectTarget?.assistantMessageId || effectTarget?.userMessageId || run.assistant_message_id || run.user_message_id || null,
            variantId: effectTarget?.selectedVariantId || run.selected_variant_id || null,
            chatRevision: Number(this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(run.chat_id)?.revision || 0),
            componentRevisions: Object.fromEntries(this.database.prepare(`SELECT component_name, revision
                FROM multihog_components WHERE (scope_type = 'global' AND scope_id = 'current')
                OR (scope_type = 'campaign' AND scope_id = ?)`).all(run.chat_id)
                .map(row => [row.component_name, Number(row.revision)])), mutationId, payload, now,
        });
    }

    recordGenerationEvent({ runId, type, mutationId, payload = {} }) {
        if (!mutationId) throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        const eventType = String(type || '').trim();
        if (!eventType) throw new MultihogStateError('An event type is required.', 'INVALID_GENERATION_EVENT', 400);
        return commitGenerationMutation(this, {
            mutationId, request: { action: 'generation.event', runId, type: eventType, payload }, apply: () => {
                const run = this.database.prepare('SELECT * FROM multihog_generation_runs WHERE id = ?').get(String(runId || ''));
                if (!run) throw new MultihogStateError('Generation run not found.', 'GENERATION_RUN_NOT_FOUND', 404);
                const now = Date.now();
                this.#recordRunLifecycle(run.id, eventType, mutationId, payload, now);
                return { runId: run.id, type: eventType };
            } });
    }

    /** Publish only phase identifiers from the worker that currently owns the job. */
    recordGenerationActivity({ job, source, stage }) {
        const { runId, id: jobId, leaseToken } = job;
        try {
            this.database.exec('BEGIN IMMEDIATE');
            try {
                const now = Date.now();
                const current = this.database.prepare(`SELECT chat_id, attempt_count FROM multihog_generation_jobs
                    WHERE id = ? AND run_id = ? AND status = 'running' AND lease_token = ? AND lease_expires_at > ?`)
                    .get(jobId, runId, leaseToken, now);
                if (current) recordLifecycleEvent(this.database, {
                    type: 'generation:activity', chatId: current.chat_id, generationId: runId,
                    mutationId: `activity:${crypto.randomUUID()}`, payload: { jobId, attempt: Number(current.attempt_count), source, stage }, now,
                });
                this.database.exec('COMMIT');
            } catch (error) {
                this.database.exec('ROLLBACK');
                throw error;
            }
        } catch {
            // Progress is informational. A log failure must never replay a committed tool.
            console.warn('[Multihog] Generation activity could not be recorded.');
        }
    }

    pauseForClientTool({ jobId, leaseToken, toolCall }) {
        if (!toolCall || !toolCall.name) {
            throw new MultihogStateError('A client tool call is required.', 'INVALID_CLIENT_TOOL', 400);
        }
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId: `job-client-tool:${jobId}:${leaseToken}`,
            request: { action: 'job.client-tool', jobId, leaseToken, toolCall }, apply: () => {
                const job = this.database.prepare('SELECT * FROM multihog_generation_jobs WHERE id = ?').get(String(jobId || ''));
                if (!job) throw new MultihogStateError('Generation job not found.', 'GENERATION_JOB_NOT_FOUND', 404);
                if (job.status !== 'running' || job.lease_token !== leaseToken || Number(job.lease_expires_at) <= now) {
                    throw new MultihogStateError('Generation job lease is no longer valid.', 'GENERATION_JOB_LEASE_CONFLICT', 409);
                }
                const payload = { ...parse(job.payload_json, {}), clientToolCall: toolCall };
                this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'awaiting_client_tool',
                    payload_json = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`)
                    .run(serialize(payload), now, job.id);
                this.database.prepare(`UPDATE multihog_generation_runs SET status = 'awaiting_client_tool', updated_at = ?
                    WHERE id = ?`).run(now, job.run_id);
                this.#recordRunLifecycle(job.run_id, 'generation:awaiting-client-tool', `job-client-tool:${jobId}:${leaseToken}`,
                    { toolCall: { name: toolCall.name } }, now);
                return { runId: job.run_id, toolCall: { name: toolCall.name } };
            } });
        return { ...result, run: this.getGenerationRun(result.runId) };
    }

    resumeClientTool({ runId, jobId, mutationId, toolResult, expectedRevision }) {
        if (!mutationId) throw new MultihogStateError('mutationId is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId, request: { action: 'job.resume-client-tool', jobId, toolResult,
                ...(runId === undefined ? {} : { runId }),
                ...(expectedRevision === undefined ? {} : { expectedRevision }) }, apply: () => {
                const job = this.database.prepare('SELECT * FROM multihog_generation_jobs WHERE id = ?').get(String(jobId || ''));
                if (!job) throw new MultihogStateError('Generation job not found.', 'GENERATION_JOB_NOT_FOUND', 404);
                if (runId !== undefined && job.run_id !== runId) {
                    throw new MultihogStateError('The client tool does not belong to this run.', 'CLIENT_TOOL_RUN_CONFLICT', 409);
                }
                this.#assertGenerationActionRevision(this.getGenerationRun(job.run_id), expectedRevision);
                if (job.status !== 'awaiting_client_tool') {
                    throw new MultihogStateError('Only a paused Narrator job can resume a client tool.',
                        'CLIENT_TOOL_NOT_PAUSED', 409);
                }
                const payload = { ...parse(job.payload_json, {}), clientToolResult: toolResult ?? null };
                this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'queued', payload_json = ?,
                    updated_at = ? WHERE id = ?`).run(serialize(payload), now, job.id);
                this.database.prepare(`UPDATE multihog_generation_runs SET status = 'queued', updated_at = ?
                    WHERE id = ? AND status = 'awaiting_client_tool'`).run(now, job.run_id);
                return { runId: job.run_id, jobId: job.id };
            } });
        return this.getGenerationRun(result.runId);
    }

    #restoreNarratorDraft(runId, now) {
        const run = this.database.prepare('SELECT * FROM multihog_generation_runs WHERE id = ?').get(runId);
        if (!run?.assistant_message_id) return null;
        if (run.draft_id) {
            const existing = this.database.prepare('SELECT draft_id FROM chat_stream_drafts WHERE draft_id = ?')
                .get(run.draft_id);
            if (existing) return existing.draft_id;
        }
        const byMessage = this.database.prepare(`SELECT draft_id FROM chat_stream_drafts
            WHERE chat_id = ? AND message_id = ?`).get(run.chat_id, run.assistant_message_id);
        if (byMessage) {
            this.database.prepare('UPDATE multihog_generation_runs SET draft_id = ?, updated_at = ? WHERE id = ?')
                .run(byMessage.draft_id, now, runId);
            return byMessage.draft_id;
        }
        const chat = this.database.prepare('SELECT revision FROM chats WHERE id = ?').get(run.chat_id);
        const draftId = crypto.randomUUID();
        const snapshot = parse(run.prompt_snapshot_json, {});
        const requestedMode = snapshot.mode;
        const mode = ['swipe', 'continue'].includes(requestedMode) ? requestedMode : 'append';
        const original = mode === 'continue'
            ? snapshot.chat?.messages?.find(message => message.id === snapshot.targetMessageId)?.payload : null;
        const payload = {
            ...original,
            name: resolveNarratorName({ profile: parse(run.profile_snapshot_json, {}), promptSnapshot: snapshot }),
            mes: snapshot.continuationPrefix ?? original?.mes ?? '',
            extra: { ...original?.extra, streaming: true },
        };
        this.database.prepare(`INSERT INTO chat_stream_drafts(
            draft_id, chat_id, message_id, mode, payload_json, draft_revision, base_chat_revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`).run(
            draftId, run.chat_id, run.assistant_message_id, mode,
            serialize(payload), Number(chat?.revision || 1), now);
        this.database.prepare('UPDATE multihog_generation_runs SET draft_id = ?, updated_at = ? WHERE id = ?')
            .run(draftId, now, runId);
        return draftId;
    }

    #assertGenerationActionRevision(run, expectedRevision) {
        // Internal worker/repository calls already execute under the unified writer. Browser actions
        // additionally carry the inspected chat revision, validated inside the same transaction.
        if (expectedRevision === undefined) return;
        const actual = this.database.prepare('SELECT revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(run.chatId);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
            throw new MultihogStateError('A positive expectedRevision is required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        if (!actual || Number(actual.revision) !== expectedRevision) {
            throw new MultihogStateError('The chat changed after these turn controls were loaded.', 'REVISION_CONFLICT', 409,
                { expected: expectedRevision, actual: Number(actual?.revision || 0) });
        }
    }

    retryGeneration(runId, { expectedRevision, mutationId = `generation-retry:${crypto.randomUUID()}` } = {}) {
        const now = Date.now();
        const result = commitGenerationMutation(this, {
            mutationId,
            request: { action: 'generation.retry', runId, ...(expectedRevision === undefined ? {} : { expectedRevision }) }, apply: () => {
                const run = this.getGenerationRun(runId);
                this.#assertGenerationActionRevision(run, expectedRevision);
                if (run.status !== 'barrier_failed') {
                    throw new MultihogStateError('Only a failed turn barrier can be retried.', 'GENERATION_RETRY_NOT_FAILED', 409);
                }
                if (run.jobs.some(job => job.kind === 'narrator' && job.status === 'failed')) {
                    this.#restoreNarratorDraft(runId, now);
                }
                const result = this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'queued', attempt_count = 0,
                next_attempt_at = NULL, lease_token = NULL, lease_expires_at = NULL, error_json = NULL,
                completed_at = NULL, updated_at = ? WHERE run_id = ? AND status = 'failed'`).run(now, runId);
                this.database.prepare(`UPDATE multihog_generation_runs SET
                status = CASE WHEN selected_variant_id IS NULL AND coalesce(json_extract(prompt_snapshot_json, '$.mode'), '') <> 'manual'
                    THEN 'queued' ELSE 'streaming' END,
                error_json = NULL, updated_at = ?
                WHERE id = ? AND status IN ('failed', 'barrier_failed')`).run(now, runId);
                return { retried: Number(result.changes) };
            } });
        return { ...result, run: this.getGenerationRun(runId) };
    }

    #queueSceneArtWithinTransaction(run, now) {
        return this.images.queueSceneWithinTransaction(run, prepared => this.#applyComponentWrite({
            scope: CAMPAIGN_SCOPE, scopeId: run.chatId, component: MULTIHOG_COMPONENTS.VISUAL,
            expectedRevision: prepared.visualRevision, mutationId: `scene-art-cadence:${run.id}`,
            operations: [{ type: 'set', path: 'sceneArtCadence', value: prepared.cadence }],
            variantId: run.selectedVariantId,
        }, now), now);
    }

    waiveFailedJobs({ runId, jobIds, inputRevisions, mutationId, expectedRevision }) {
        if (!mutationId || !Array.isArray(jobIds) || !jobIds.length) {
            throw new MultihogStateError('A mutationId and failed job IDs are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        const now = Date.now();
        const result = commitGenerationMutation(this, { mutationId,
            request: { action: 'generation.waive', runId, jobIds, inputRevisions,
                ...(expectedRevision === undefined ? {} : { expectedRevision }) }, apply: () => {
                const run = this.getGenerationRun(runId);
                this.#assertGenerationActionRevision(run, expectedRevision);
                if (serialize(run.inputRevisions) !== serialize(inputRevisions || {})) {
                    throw new MultihogStateError('The stale-state waiver no longer matches this run.', 'STALE_WAIVER_REVISION_CONFLICT', 409);
                }
                const failed = run.jobs.filter(job => job.required && job.status === 'failed').map(job => job.id);
                if (jobIds.some(id => !failed.includes(id))) {
                    throw new MultihogStateError('Only named failed required jobs can be waived.', 'INVALID_STALE_WAIVER', 400);
                }
                if (run.jobs.some(job => job.kind === 'narrator' && jobIds.includes(job.id))) {
                    throw new MultihogStateError('A failed Narrator job cannot be waived.', 'NARRATOR_WAIVER_REJECTED', 400);
                }
                if (run.jobs.some(job => job.kind === 'prompt-snapshot' && jobIds.includes(job.id))) {
                    throw new MultihogStateError('A validated prompt snapshot is required before generation.',
                        'PROMPT_SNAPSHOT_WAIVER_REJECTED', 400);
                }
                if (run.jobs.some(job => job.kind === 'derived-rebuild-context' && jobIds.includes(job.id))) {
                    throw new MultihogStateError('Validated historical context is required before rebuilding state.',
                        'REBUILD_CONTEXT_WAIVER_REJECTED', 400);
                }
                const waiverId = crypto.randomUUID();
                this.database.prepare(`INSERT INTO multihog_stale_waivers(
                id, run_id, chat_id, failed_job_ids_json, input_revisions_json, mutation_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(waiverId, runId, run.chatId, serialize(jobIds),
                    serialize(inputRevisions || {}), mutationId, now);
                const update = this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'waived', updated_at = ?,
                completed_at = ? WHERE id = ? AND run_id = ? AND status = 'failed'`);
                for (const jobId of jobIds) update.run(now, now, jobId, runId);
                const remaining = Number(this.database.prepare(`SELECT count(*) AS count FROM multihog_generation_jobs
                WHERE run_id = ? AND required = 1 AND status NOT IN ('succeeded', 'waived', 'cancelled')`).get(runId).count);
                if (!remaining) {
                    this.database.prepare(`UPDATE multihog_generation_runs SET status = 'finalized', error_json = NULL,
                    updated_at = ?, finalized_at = coalesce(finalized_at, ?) WHERE id = ?`).run(now, now, runId);
                    this.#queueSceneArtWithinTransaction(run, now);
                    this.#maintainGenerationHistoryWithinTransaction(now, runId);
                } else {
                    this.database.prepare(`UPDATE multihog_generation_runs SET
                    status = CASE WHEN selected_variant_id IS NULL THEN 'queued' ELSE 'streaming' END,
                    error_json = NULL, updated_at = ? WHERE id = ? AND status = 'barrier_failed'
                    AND NOT EXISTS (SELECT 1 FROM multihog_generation_jobs
                        WHERE run_id = ? AND required = 1 AND status = 'failed')`).run(now, runId, runId);
                }
                return { waiverId, waivedJobIds: jobIds };
            } });
        return { ...result, run: this.getGenerationRun(runId) };
    }

    commitRuntimePower(input = {}) {
        const { chatId, enabled, expectedRevision, mutationId } = input;
        if (Object.keys(input).some(key => !['chatId', 'enabled', 'expectedRevision', 'mutationId'].includes(key))
            || typeof chatId !== 'string' || (chatId && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(chatId))
            || typeof enabled !== 'boolean') {
            throw new MultihogStateError('An immutable chat target (or empty global target) and boolean power value are required.', 'INVALID_RUNTIME_POWER', 400);
        }
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0
            || typeof mutationId !== 'string' || !mutationId.trim() || mutationId.length > 128) {
            throw new MultihogStateError('An inspected revision and mutation ID are required.', 'REVISION_CONTRACT_REQUIRED', 428);
        }
        return commitGenerationMutation(this, { mutationId, request: { action: 'runtime.power', ...input }, apply: () => {
            if (chatId && !this.database.prepare('SELECT id FROM chats WHERE id = ? AND deleted_at IS NULL').get(chatId)) {
                throw new MultihogStateError('The power action chat no longer exists.', 'CHAT_NOT_FOUND', 404);
            }
            const current = this.getComponent(GLOBAL_SCOPE, GLOBAL_SCOPE_ID, MULTIHOG_COMPONENTS.GLOBAL_CONFIG);
            const now = Date.now();
            const result = this.#applyComponentWrite({ scope: GLOBAL_SCOPE, scopeId: GLOBAL_SCOPE_ID,
                component: MULTIHOG_COMPONENTS.GLOBAL_CONFIG, expectedRevision, mutationId,
                operations: [enabled ? { type: 'delete', path: 'enabled' } : { type: 'set', path: 'enabled', value: false }] }, now);
            const cancelledRunIds = [];
            if (!enabled && current.value.enabled !== false && chatId) {
                const runs = this.database.prepare(`SELECT r.id FROM multihog_generation_runs r
                    WHERE r.chat_id = ? AND json_extract(r.prompt_snapshot_json, '$.mode') = 'manual'
                    AND r.status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed')
                    AND EXISTS (SELECT 1 FROM multihog_generation_jobs j WHERE j.run_id = r.id
                        AND j.kind IN ('lorebook-agent', 'map-updater', 'map-evolution')) ORDER BY r.id`).all(chatId);
                for (const run of runs) {
                    if (this.#abortGenerationWithinTransaction(this.getGenerationRun(run.id), mutationId, now).aborted) cancelledRunIds.push(run.id);
                }
            }
            return { ...result, chatId, mutationId, enabled, cancelledRunIds };
        } });
    }

    abortGeneration(runId, { expectedRevision, mutationId = `generation-abort:${crypto.randomUUID()}`,
        cancelPostTurn = false, pendingDraft = null } = {}) {
        const now = Date.now();
        const allowPostTurn = cancelPostTurn === true;
        const result = commitGenerationMutation(this, {
            mutationId,
            request: { action: 'generation.abort', runId, ...(expectedRevision === undefined ? {} : { expectedRevision }),
                ...(allowPostTurn ? { cancelPostTurn: true } : {}) }, apply: () => {
                const run = this.getGenerationRun(runId);
                this.#assertGenerationActionRevision(run, expectedRevision);
                return this.#abortGenerationWithinTransaction(run, mutationId, now, {
                    cancelPostTurn: allowPostTurn, preserveReply: true, pendingDraft,
                });
            } });
        return { ...result, run: this.getGenerationRun(runId) };
    }

    /** Caller owns BEGIN IMMEDIATE, receipts and recovery; never opens a nested transaction. */
    #abortGenerationWithinTransaction(run, mutationId, now, {
        cancelPostTurn = false, preserveReply = false, pendingDraft = null,
    } = {}) {
        const runId = run.id;
        if (run.mode !== 'manual' && run.mode !== 'rebuild' && !cancelPostTurn && run.selectedVariantId
            && run.jobs.some(job => job.required && !['succeeded', 'waived', 'cancelled'].includes(job.status))) {
            throw new MultihogStateError('The reply is committed. Required post-turn work must finish or be explicitly waived.',
                'TURN_BARRIER_ABORT_REJECTED', 409);
        }
        const result = this.database.prepare(`UPDATE multihog_generation_runs SET status = 'aborted', updated_at = ?
        WHERE id = ? AND status IN ('queued', 'streaming', 'awaiting_client_tool', 'barrier_failed')`).run(now, runId);
        if (result.changes && !run.selectedVariantId) releaseAbortedNarratorToolEffects(this.database, runId);
        if (result.changes && preserveReply && run.draftId) this.#saveInterruptedNarratorReply(run, now, pendingDraft);
        this.database.prepare(`UPDATE multihog_generation_jobs SET status = 'cancelled', lease_token = NULL,
        lease_expires_at = NULL, updated_at = ?, completed_at = ? WHERE run_id = ?
        AND status IN ('queued', 'running', 'waiting_retry', 'awaiting_client_tool', 'failed')`).run(now, now, runId);
        if (run.draftId) {
            this.database.prepare('DELETE FROM chat_stream_drafts WHERE draft_id = ?').run(run.draftId);
            this.database.prepare('UPDATE multihog_generation_runs SET draft_id = NULL WHERE id = ?').run(runId);
        }
        if (result.changes) this.#recordRunLifecycle(runId, 'generation:failed', mutationId, { status: 'aborted' }, now);
        this.#maintainGenerationHistoryWithinTransaction(now, runId);
        return { aborted: Boolean(result.changes) };
    }

    #saveInterruptedNarratorReply(run, now, pendingDraft) {
        const draft = this.database.prepare('SELECT * FROM chat_stream_drafts WHERE draft_id = ?').get(run.draftId);
        if (!draft || run.selectedVariantId) return;
        const checkpoint = parse(draft.payload_json, {});
        const hasPendingText = pendingDraft?.revision === Number(draft.draft_revision)
            && String(pendingDraft.payload.mes || '').startsWith(String(checkpoint.mes || ''))
            && this.database.prepare(`SELECT 1 FROM multihog_generation_jobs WHERE id = ? AND run_id = ?
                AND kind = 'narrator' AND status = 'running' AND lease_token = ? AND lease_expires_at > ?`)
                .get(pendingDraft.jobId, run.id, pendingDraft.leaseToken, now);
        if (!hasPendingText && Number(draft.draft_revision) === 1) return;
        const { interruptMessages, ...payload } = hasPendingText ? pendingDraft.payload : checkpoint;
        const snapshot = run.promptSnapshot;
        const prefix = draft.mode === 'continue'
            ? String(snapshot.continuationPrefix
                ?? snapshot.chat?.messages?.find(message => message.id === snapshot.targetMessageId)?.payload?.mes ?? '')
            : '';
        const text = String(payload.mes || '');
        if (!text.slice(prefix.length).trim()) return;
        const chat = this.database.prepare('SELECT id, revision FROM chats WHERE id = ? AND deleted_at IS NULL').get(run.chatId);
        if (!chat || Number(chat.revision) !== Number(draft.base_chat_revision)) {
            throw new MultihogStateError('The chat changed during Narrator generation.', 'REVISION_CONFLICT', 409);
        }
        payload.extra = { ...payload.extra, streaming: false };
        payload.gen_finished = now;
        const { variantId } = commitNarratorMessage(this.database, {
            runId: run.id, chat, messageId: run.assistantMessageId, mode: draft.mode, payload,
            interrupts: Array.isArray(interruptMessages) ? interruptMessages : [], now,
        });
        this.database.prepare('UPDATE multihog_generation_runs SET selected_variant_id = ? WHERE id = ?').run(variantId, run.id);
        this.database.prepare('UPDATE chats SET revision = revision + 1, projection_dirty = 1, updated_at = ? WHERE id = ?')
            .run(now, chat.id);
    }

    pruneVariantEffects() {
        return commitGenerationMutation(this, {
            mutationId: `effects-prune:${crypto.randomUUID()}`, request: { action: 'effects.prune' },
            apply: () => pruneVariantEffectData(this.database) });
    }

    getStatus() {
        const walPath = `${this.databasePath}-wal`;
        return {
            healthy: true,
            writable: true,
            databasePath: this.databasePath,
            schemaVersion: 1,
            generationProfileRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_generation_profiles').get().count),
            generationProfileBytes: Number(this.database.prepare(`SELECT coalesce(sum(length(config_json) + length(secret_refs_json)), 0) AS bytes
                FROM multihog_generation_profiles`).get().bytes),
            componentRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_components').get().count),
            componentBytes: Number(this.database.prepare('SELECT coalesce(sum(length(payload)), 0) AS bytes FROM multihog_components').get().bytes),
            memoHistoryRows: Number(this.database.prepare('SELECT count(*) AS count FROM campaign_history').get().count),
            memoRedoRows: Number(this.database.prepare('SELECT count(*) AS count FROM campaign_redo').get().count),
            memoHistoryBytes: Number(this.database.prepare('SELECT coalesce(sum(length(compressed_payload)), 0) AS bytes FROM history_blobs').get().bytes),
            memoHistoryLimitBytes: this.memoHistoryRetentionBytes,
            evolutionHistoryRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_evolution_history').get().count),
            evolutionHistoryBytes: Number(this.database.prepare('SELECT coalesce(sum(raw_bytes + length(compressed_payload)), 0) AS bytes FROM multihog_evolution_history').get().bytes),
            evolutionHistoryLimitBytes: 16 * 1024 * 1024,
            receiptRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_mutation_receipts').get().count),
            generationReceiptRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_generation_receipts').get().count),
            eventRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_lifecycle_events').get().count),
            generationRuns: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_generation_runs').get().count),
            generationRunBytes: Number(this.database.prepare(`SELECT coalesce(sum(
                length(CAST(profile_snapshot_json AS BLOB)) + length(CAST(prompt_snapshot_json AS BLOB))
                + length(CAST(input_revisions_json AS BLOB)) + coalesce(length(CAST(error_json AS BLOB)), 0)
            ), 0) AS bytes FROM multihog_generation_runs`).get().bytes),
            generationJobs: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_generation_jobs').get().count),
            narratorToolRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_narrator_tools').get().count),
            narratorToolBytes: Number(this.database.prepare(`SELECT coalesce(sum(length(CAST(call_json AS BLOB))
                + length(CAST(result_json AS BLOB)) + coalesce(length(effects), 0)), 0) AS bytes
                FROM multihog_narrator_tools`).get().bytes),
            pendingNarratorEffectBytes: Number(this.database.prepare('SELECT coalesce(sum(effects_bytes), 0) AS bytes FROM multihog_narrator_tools').get().bytes),
            generationJobBytes: Number(this.database.prepare(`SELECT coalesce(sum(
                length(CAST(dependencies_json AS BLOB)) + length(CAST(input_revisions_json AS BLOB)) + length(CAST(payload_json AS BLOB))
                + coalesce(length(CAST(output_json AS BLOB)), 0) + coalesce(length(CAST(error_json AS BLOB)), 0)
            ), 0) AS bytes FROM multihog_generation_jobs`).get().bytes),
            utilityRuns: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_utility_runs').get().count),
            images: this.images.status(),
            utilityRunBytes: Number(this.database.prepare(`SELECT coalesce(sum(
                length(profile_snapshot_json) + length(messages_json) + length(tools_json) + length(policy_json)
                + coalesce(length(output_json), 0) + coalesce(length(error_json), 0)
            ), 0) AS bytes FROM multihog_utility_runs`).get().bytes),
            variantRows: Number(this.database.prepare('SELECT count(*) AS count FROM multihog_message_variants').get().count),
            effectBytes: Number(this.database.prepare(`SELECT (SELECT coalesce(sum(length(effect_json)), 0)
                FROM multihog_variant_effect_sets) + (SELECT coalesce(sum(length(compressed_json)), 0)
                FROM multihog_variant_effect_blobs) AS bytes`).get().bytes),
            nonselectedEffectBytes: Number(this.database.prepare(`SELECT (SELECT coalesce(sum(length(effect_json)), 0)
                FROM multihog_variant_effect_sets WHERE selected = 0) + (SELECT coalesce(sum(raw_bytes), 0)
                FROM multihog_variant_effect_blobs b WHERE EXISTS (SELECT 1 FROM multihog_variant_effect_sets e
                    WHERE e.checksum = b.checksum AND e.selected = 0) AND NOT EXISTS (SELECT 1 FROM multihog_variant_effect_sets e
                    WHERE e.checksum = b.checksum AND e.selected = 1)) AS bytes`).get().bytes),
            rebuildProfileBytes: Number(this.database.prepare('SELECT coalesce(sum(length(profile_json)), 0) AS bytes FROM multihog_rebuild_profiles').get().bytes),
            walBytes: fs.existsSync(walPath) ? fs.statSync(walPath).size : 0,
        };
    }
}
