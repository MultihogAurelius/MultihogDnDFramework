import { generationSettings } from './generation-settings.js';
import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { MODULE_BOOK_CATEGORY } from '../../public/scripts/extensions/multihog/src/state/default-modules.js';
import { buildKeyringText, isConcatenatedNameDump } from '../../public/scripts/extensions/multihog/src/state/lorebook-keyring.js';
import { findNthUserMessageStartIdx, formatAgentChatLogFromIndex } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { MultihogStateError } from './errors.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';
import { isWorldReportEntry } from '../../public/scripts/extensions/multihog/src/state/lore-entry-role.js';
import { prepareLorebookRewrite, validateLorebookAppend, validateLorebookConsolidation, validateLorebookRecord } from './lorebook-mutation-policy.js';
import { eligibleLorebookCoreFields, prepareLorebookCoreUpdates } from './lorebook-core-updates.js';
import { prepareInitialNpcRelationships } from './lorebook-initial-relationships.js';
import { composeLorebookAgentPrompt } from './lorebook-agent-prompt.js';
import { LOREBOOK_CLEANUP_INSTRUCTIONS, prepareLorebookCleanup, selectLorebookCleanupCandidates } from './lorebook-cleanup.js';
import { LOREBOOK_FULL_AUDIT_INSTRUCTION } from '../../public/scripts/extensions/multihog/src/state/module-instructions.js';
import { measurePromptText } from './prompt-accounting.js';
import { executeSceneArchive } from './scene-archive.js';
import { composeLorebookAgentContext, lorebookVisibleContent, scopedActiveLoreIds, searchLorebookVisibleBodies, visibleLorebookCatalog }
    from './lorebook-agent-context.js';
import { normalizeFieldsInput } from '../lorebooks/entity-fields.js';
import { leafLocationName } from '../lorebooks/location-tree.js';

export const LOREBOOK_AGENT_JOB_KIND = 'lorebook-agent';
export const LOREBOOK_AGENT_LEASE_MS = 3 * 60 * 1000;
const MAX_TOOL_ROUNDS = 5;

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function runtimeSettings(repository, run) {
    return generationSettings(repository, run, [
        MULTIHOG_COMPONENTS.TRACKER,
        MULTIHOG_COMPONENTS.SCHEDULER,
    ]);
}

function enabledCategories(settings) {
    const modules = asObject(settings.routerModules);
    const stock = Object.values(modules)
        .filter(module => module?.enabled !== false && module?.tag)
        .map(module => String(module.tag).trim().toUpperCase());
    const custom = (settings.routerCustomTags || [])
        .filter(module => module?.enabled !== false && module?.tag)
        .map(module => String(module.tag).trim().toUpperCase());
    return [...new Set([...stock, ...custom])];
}

function categoryBook(category, settings, catalog, scopeBooks, lore) {
    const tag = String(category || 'WI').trim().toUpperCase() || 'WI';
    const existing = catalog.find(row => String(row.category).toUpperCase() === tag)?.book;
    if (existing) return existing;
    const moduleKey = Object.entries(asObject(settings.routerModules))
        .find(([, module]) => String(module?.tag || '').toUpperCase() === tag)?.[0];
    const suffix = MODULE_BOOK_CATEGORY[moduleKey] || (tag === 'WI' ? 'Lore' : tag);
    const matching = (scopeBooks || []).find(name => String(name).toLowerCase().endsWith(`_${String(suffix).toLowerCase()}`));
    if (matching) return matching;
    const prefix = String(settings.routerCampaignPrefix || '').trim();
    const preferred = prefix ? `${prefix}_${suffix}` : suffix;
    // A book name is only a creation label. Another campaign may already own it.
    for (let index = 1; ; index++) {
        const name = index === 1 ? preferred : `${preferred} (${index})`;
        const scoped = scopeBooks.find(book => book.toLowerCase() === name.toLowerCase());
        if (scoped) return scoped;
        if (!lore.getBookRevision(name)) return name;
    }
}

function toolDefinitions(categories, settings, manual) {
    const visualUpdate = description => ({ type: 'array', description, items: { type: 'object',
        properties: { id: { type: 'string', description: 'Scoped NPC compact ID, or PC for the linked player card.' },
            content: { type: 'string', description: 'Only the new field value. No section headers, CORE or MAP delimiters.' } },
        required: ['id', 'content'], additionalProperties: false } });
    return [{
        type: 'function',
        function: {
            name: 'grep_lore',
            description: 'Search scoped entry bodies for one fact or short phrase. Never use search to establish whether an entity exists; the archive index is complete.',
            parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
    }, {
        type: 'function',
        function: {
            name: 'read_entry',
            description: 'Read one archived entry body by immutable compact ID.',
            parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        },
    }, {
        type: 'function',
        function: {
            name: 'commit',
            description: 'Atomically commit all lore, structured identity fields, and activation changes, then finish. Rewrite and consolidation touch narrative chronicles only; identity fields live in fields and are edited via core/appearance/equipment.',
            parameters: {
                type: 'object',
                properties: {
                    record: { type: 'array', description: 'One item per new entity. Each item must supply nonempty fields or chronicle content.',
                        items: { type: 'object', properties: {
                        label: { type: 'string' }, keys: { type: 'array', maxItems: 6, items: { type: 'string' } },
                        fields: { type: 'object', minProperties: 1, additionalProperties: { type: 'string' },
                            description: 'Structured identity fields keyed by section name (e.g. Species, Body, Worn Equipment, Personality, Combat Profile, Overview).' },
                        content: { type: 'string', minLength: 1, description: 'Chronicle narrative lines (optional when fields carries the identity).' },
                        category: { type: 'string', enum: categories },
                        parentId: { type: 'string', description: 'LOC records only. Use an existing LOC compact ID from context or a $record:N reference to an earlier LOC record. Label is the local child name.' },
                    }, required: ['label', 'category'], anyOf: [{ required: ['fields'] }, { required: ['content'] }], additionalProperties: false } },
                    update: { type: 'array', items: { type: 'object', properties: {
                        id: { type: 'string' }, content: { type: 'string' },
                    }, required: ['id', 'content'] } },
                    rewrite: { type: 'array', items: { type: 'object', properties: {
                        id: { type: 'string' }, content: { type: 'string' },
                    }, required: ['id', 'content'] } },
                    consolidate: { type: 'array', items: { type: 'object', properties: {
                        targets: { type: 'array', items: { type: 'string' } },
                        survivor: { type: 'string' }, content: { type: 'string' },
                    }, required: ['targets', 'survivor', 'content'] } },
                    rename: { type: 'array', items: { type: 'object', properties: {
                        id: { type: 'string' }, label: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } },
                        parentId: { type: ['string', 'null'], description: 'Optional parent LOC compact ID (or null for root).' },
                    }, required: ['id'] } },
                    activate: { type: 'array', items: { type: 'string' } },
                    deactivate: { type: 'array', items: { type: 'string' } },
                    delete_ids: { type: 'array', items: { type: 'string' } },
                    appearance: visualUpdate('Update only Body: signature/default physical look, not gear. NPC compact ID or PC.'),
                    equipment: visualUpdate('Update only Worn Equipment: visibly worn/carried gear. NPC compact ID or PC.'),
                    core: { type: 'array', description: manual ? 'Explicit manual NPC identity-field update.'
                        : 'Automatic NPC core updates are limited to Combat Profile.', items: { type: 'object',
                        properties: { id: { type: 'string', description: 'Scoped NPC compact ID. Not PC.' },
                            field: { type: 'string', enum: eligibleLorebookCoreFields(settings, manual) }, content: { type: 'string' } },
                        required: ['id', 'field', 'content'], additionalProperties: false } },
                    ...(settings.npcRelationshipBars ? { rel: { type: 'array',
                        description: 'INITIAL values only for NPCs created by record in this same commit. id must be $record:0 for the first record, $record:1 for the second, etc. Never award ongoing changes here.',
                        items: { type: 'object', properties: { id: { type: 'string', pattern: '^\\$record:(0|[1-9][0-9]*)$' },
                            field: { type: 'string', enum: ['friendship', 'affection'] }, delta: { type: 'integer', minimum: -10000, maximum: 10000 } },
                        required: ['id', 'field', 'delta'], additionalProperties: false } } } : {}),
                },
            },
        },
    }];
}

function parseTextAction(value) {
    const match = String(value || '').match(/Action\s*:\s*(grep_lore|read_entry|commit)\s*\(([\s\S]*)\)\s*$/i);
    if (!match) return null;
    try {
        return { name: match[1].toLowerCase(), arguments: match[2].trim() || '{}' };
    } catch {
        return null;
    }
}

function parseArguments(call) {
    try {
        const parsed = JSON.parse(String(call?.arguments || '{}').replace(/,\s*([}\]])/g, '$1'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Expected object');
        return parsed;
    } catch {
        throw new MultihogStateError('Lorebook Agent returned malformed tool arguments.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
    }
}

function storyWindow(messages, watermark, settings) {
    const sinceLastRun = settings.routerLookbackSinceLastRun !== false;
    const start = sinceLastRun ? (watermark <= messages.length ? watermark : 0)
        : findNthUserMessageStartIdx(messages, settings.routerLookbackSinceLastUser ? 1 : Math.max(1, Number(settings.routerLookback) || 4));
    return formatAgentChatLogFromIndex(messages, start, Boolean(settings.routerIncludeHidden), sinceLastRun);
}

function dueForPass(messages, settings) {
    let watermark = Math.max(0, Number(settings.routerLastRunChatLength) || 0);
    if (watermark > messages.length) watermark = 0;
    const userTurns = messages.slice(watermark).filter(message => message?.is_user).length;
    return { due: userTurns >= Math.max(1, Number(settings.routerRunEvery) || 1), watermark, userTurns };
}

function invalidCommit(message, rule, path, rejectedId) {
    throw new MultihogStateError(message, 'LOREBOOK_AGENT_INVALID_ACTION', 502, {
        rule, path, ...(rejectedId ? { rejectedId } : {}),
    });
}

function validateCommit(args) {
    const shapes = {
        record: ['label', 'keys', 'fields', 'content', 'category', 'parentId'], update: ['id', 'content'],
        rewrite: ['id', 'content'], rename: ['id', 'label', 'keys', 'parentId'],
        consolidate: ['targets', 'survivor', 'content'],
        appearance: ['id', 'content'], equipment: ['id', 'content'], core: ['id', 'field', 'content'],
        rel: ['id', 'field', 'delta'],
        activate: null, deactivate: null, delete_ids: null,
    };
    const invalid = (path, message) => invalidCommit(message || `Invalid ${path}: check the commit tool schema.`,
        'commit_shape', path);
    if (Object.keys(args).some(key => !Object.hasOwn(shapes, key))) {
        invalid('commit', 'Commit contains an unsupported operation. Use only operations listed in the commit tool schema.');
    }
    if (Buffer.byteLength(JSON.stringify(args)) > 2 * 1024 * 1024) invalid('commit', 'Commit exceeds the size limit.');
    for (const [key, items] of Object.entries(args)) {
        if (!Array.isArray(items) || items.length > 1000) invalid(key);
        for (const [index, item] of items.entries()) {
            const path = `${key}[${index}]`;
            const shape = shapes[key];
            if (!shape) {
                if (typeof item !== 'string' || !item) invalid(path);
                continue;
            }
            if (!item || typeof item !== 'object' || Array.isArray(item)
                || Object.keys(item).some(field => !shape.includes(field))) invalid(path);
            for (const [field, value] of Object.entries(item)) {
                const fieldPath = `${path}.${field}`;
                if (field === 'keys' || field === 'targets') {
                    if (!Array.isArray(value) || value.length > (field === 'keys' ? 6 : 1000)
                        || value.some(text => typeof text !== 'string' || !text.trim())) invalid(fieldPath);
                } else if (key === 'record' && field === 'fields') {
                    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(fieldPath);
                    for (const [fKey, fVal] of Object.entries(value)) {
                        if (typeof fKey !== 'string' || !fKey.trim() || fKey.length > 128 || /[\r\n:]/.test(fKey) || typeof fVal !== 'string' || /\[\/?(?:CORE|MAP)\]/i.test(fVal)) invalid(fieldPath);
                    }
                } else if (key === 'rename' && field === 'parentId') {
                    if (value !== null && typeof value !== 'string') invalid(fieldPath);
                } else if (key === 'rel' && field === 'delta') {
                    if (!Number.isSafeInteger(value)) invalid(fieldPath);
                } else if (typeof value !== 'string') invalid(fieldPath);
            }
            const required = key === 'record' ? ['label', 'category']
                : key === 'consolidate' ? ['survivor', 'content', 'targets']
                    : key === 'rel' ? ['id', 'field', 'delta']
                    : key === 'core' ? ['id', 'field', 'content']
                    : key === 'rename' ? ['id'] : ['id', 'content'];
            if (key === 'record' && !Object.hasOwn(item, 'content') && !Object.hasOwn(item, 'fields')) {
                invalid(path, `${path} requires nonempty fields or chronicle content.`);
            }
            if (key === 'record' && item.parentId !== undefined && String(item.category).toUpperCase() !== 'LOC') {
                invalid(`${path}.parentId`, `${path}.parentId is allowed only on LOC records.`);
            }
            const missing = required.find(field => !Object.hasOwn(item, field));
            if (missing) invalid(`${path}.${missing}`, `${path}.${missing} is required.`);
            if (key === 'rename' && item.label === undefined && item.keys === undefined && item.parentId === undefined) {
                invalid(path, `${path} requires a label, keys, or parentId change.`);
            }
        }
    }
}

function prepareCommit(lore, args, settings, catalog, scope, scopeBooks, expectedBookRevisions, tracker, manual) {
    const known = new Set(catalog.map(row => row.id));
    const assertKnown = (id, path) => {
        if (known.has(id)) return id;
        const rejectedId = typeof id === 'string' && /^[A-Z][A-Z0-9_]{0,31}:[1-9]\d{0,15}$/.test(id) ? id : null;
        const hint = path.startsWith('activate[') ? ' New records activate automatically.' : '';
        invalidCommit(`${path}: unknown lore entry ID${rejectedId ? ` ${rejectedId}` : ''}. Use an exact ID from the campaign catalog.${hint}`,
            'unknown_entry_id', path, rejectedId);
    };
    const operations = [];
    const createdRefs = [];
    for (const [index, record] of (args.record || []).entries()) {
        const category = String(record?.category || '').toUpperCase();
        if (!enabledCategories(settings).includes(category)) {
            throw new MultihogStateError(`Lore category ${category || '(empty)'} is not enabled.`, 'LOREBOOK_AGENT_INVALID_ACTION', 502);
        }
        const operationIndex = operations.length;
        let resolvedParentId;
        if (record.parentId !== undefined) {
            const match = String(record.parentId).match(/^\$record:(\d+)$/);
            resolvedParentId = match ? createdRefs[Number(match[1])] : assertKnown(record.parentId, `record[${index}].parentId`);
            if (!resolvedParentId) throw new MultihogStateError(`Unknown parent record reference: ${record.parentId}.`, 'LOREBOOK_AGENT_INVALID_ACTION', 502);
            const parentCategory = match ? args.record[Number(match[1])].category : catalog.find(row => row.id === resolvedParentId)?.category;
            if (String(parentCategory).toUpperCase() !== 'LOC') {
                throw new MultihogStateError(`record[${operationIndex}].parentId must reference a LOC entry.`, 'LOREBOOK_AGENT_INVALID_ACTION', 502);
            }
        }
        let fields;
        if (record.fields !== undefined) {
            try { fields = normalizeFieldsInput(record.fields); } catch { throw new MultihogStateError('Lorebook Agent returned invalid identity fields.', 'LOREBOOK_AGENT_INVALID_ACTION', 502); }
        }
        const chronicle = validateLorebookRecord(String(record.content || '').trim());
        if (!chronicle && (!fields || !fields.length)) {
            throw new MultihogStateError('A recorded lore entry requires identity fields or chronicle content.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
        }
        const label = String(record.label || '').trim();
        operations.push({
            op: 'create', book: categoryBook(category, settings, catalog, scopeBooks, lore), category,
            label: category === 'LOC' && resolvedParentId ? leafLocationName(label) : label,
            keys: (record.keys || []).map(String).slice(0, 6),
            ...(resolvedParentId !== undefined ? { parentId: resolvedParentId } : {}),
            ...(fields ? { fields } : {}),
            content: chronicle,
        });
        createdRefs.push(`$created:${operationIndex}`);
    }
    const protectedRewrite = (id, content) => {
        const original = lore.readEntries([id])[0]?.entry.content || '';
        return prepareLorebookRewrite(original, content);
    };
    for (const [index, update] of (args.update || []).entries()) operations.push({ op: 'append', id: assertKnown(update.id, `update[${index}].id`), content: validateLorebookAppend(update.content) });
    for (const [index, rewrite] of (args.rewrite || []).entries()) operations.push({
        op: 'replace', id: assertKnown(rewrite.id, `rewrite[${index}].id`), content: protectedRewrite(rewrite.id, rewrite.content),
    });
    for (const [index, rename] of (args.rename || []).entries()) operations.push({
        op: 'patch', id: assertKnown(rename.id, `rename[${index}].id`),
        ...(rename.label === undefined ? {} : { label: rename.label }),
        ...(rename.keys === undefined ? {} : { keys: rename.keys }),
        ...(rename.parentId === undefined ? {} : { parentId: rename.parentId === null ? null : assertKnown(rename.parentId, `rename[${index}].parentId`) }),
    });
    for (const [index, id] of (args.delete_ids || []).entries()) {
        operations.push({ op: 'delete', id: assertKnown(id, `delete_ids[${index}]`) });
    }

    const consolidated = new Set();
    for (const [index, item] of (args.consolidate || []).entries()) {
        const survivorId = assertKnown(item.survivor, `consolidate[${index}].survivor`);
        const targetIds = (item.targets || []).map((id, targetIndex) => assertKnown(id, `consolidate[${index}].targets[${targetIndex}]`));
        if (!targetIds.length || targetIds.includes(survivorId) || new Set(targetIds).size !== targetIds.length) {
            throw new MultihogStateError('Consolidation needs distinct targets and a separate survivor.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
        }
        const targets = lore.readEntries(targetIds);
        const survivorRow = lore.readEntries([survivorId])[0];
        validateLorebookConsolidation(survivorRow?.entry.content || '',
            targets.map(row => row.entry.content));
        if (targets.some(row => row.hasMap)) {
            throw new MultihogStateError('Consolidation cannot remove a mapped entry.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
        }
        const survivorFields = new Set((survivorRow?.fields || []).map(item => `${item.key.toLowerCase()}=${item.value}`));
        for (const target of targets) {
            if ((target.fields || []).some(item => !survivorFields.has(`${item.key.toLowerCase()}=${item.value}`))) {
                throw new MultihogStateError('Consolidation cannot discard a different protected identity block.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
            }
        }
        for (const id of targetIds) consolidated.add(id);
        operations.push({ op: 'consolidate', survivorId, targetIds, content: protectedRewrite(survivorId, item.content) });
    }

    const core = prepareLorebookCoreUpdates({ lore, catalog, args, settings, operations, tracker, manual });
    const relationships = prepareInitialNpcRelationships(args, settings);
    core.trackerOperations.push(...relationships.operations);
    core.initializedRelationshipCount = relationships.initializedCount;
    operations.push(...core.loreOperations);

    const pinned = new Set(scope.value.pinnedRouterKeys || []);
    const deleted = new Set([...(args.delete_ids || []), ...consolidated]);
    const deactivated = new Set((args.deactivate || []).map((id, index) => assertKnown(id, `deactivate[${index}]`)).filter(id => !pinned.has(id)));
    const nextActive = [...new Set([
        ...scopedActiveLoreIds(scope.value, catalog).filter(id => !deleted.has(id) && !deactivated.has(id)),
        ...(args.activate || []).map((id, index) => assertKnown(id, `activate[${index}]`)),
        ...createdRefs,
    ])];
    const nextState = {
        ...scope.value,
        activeRouterKeys: nextActive,
        keywordActivatedKeys: [],
        pinnedRouterKeys: (scope.value.pinnedRouterKeys || []).filter(id => !deleted.has(id)),
        campaignBooks: [...new Set([...scopeBooks, ...operations.filter(op => op.op === 'create').map(op => op.book)])],
        routerLog: [...(scope.value.routerLog || []), {
            time: Date.now(), activate: args.activate || [], deactivate: args.deactivate || [],
            record: createdRefs, delete: args.delete_ids || [], reason: 'Server-owned Lorebook Agent pass.',
        }].slice(-100),
    };
    return { core, loreWrite: {
        operations,
        scopeState: nextState, expectedScopeRevision: scope.revision,
        expectedBookRevisions,
    } };
}

function watermarkWrite(scheduler, messages, automatic) {
    return {
        component: MULTIHOG_COMPONENTS.SCHEDULER, expectedRevision: scheduler.revision,
        operations: [
            { type: 'set', path: 'routerLastRunChatLength', value: messages.length },
            { type: 'set', path: 'routerLastRunAt', value: Date.now() },
            ...(automatic ? [{ type: 'set', path: 'routerCompletedPasses', value: automatic.passCount }] : []),
        ],
    };
}

/** Run one scheduled, server-owned Lorebook Agent pass with the complete inactive keyring. */
export async function executeLorebookAgentJob({ repository, chats, lore, job, provider, directories, readSecret }) {
    const run = getJobGenerationRun(repository, job);
    const manual = run.mode === 'manual' && run.promptSnapshot?.agentKind === LOREBOOK_AGENT_JOB_KIND
        ? run.promptSnapshot.manualLorebook : null;
    const audit = manual?.mode === 'audit' ? manual : null;
    const chunkIndex = audit ? job.payload?.manualChunk : 0;
    if (audit && (!Number.isInteger(chunkIndex) || typeof audit.chunks?.[chunkIndex]?.narrative !== 'string')) {
        throw new MultihogStateError('The queued Lorebook audit chunk is unavailable.', 'AGENT_PLAN_UNAVAILABLE', 409);
    }
    if (audit && !audit.chunks[chunkIndex].narrative) return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
        output: { skipped: 'no_audit_narrative', affectedIds: [], chunkIndex, chunkCount: audit.chunks.length } });
    const settings = runtimeSettings(repository, run);
    const scheduledCleanup = job.kind === 'lorebook-cleanup';
    if (scheduledCleanup) {
        const predecessor = run.jobs.find(item => job.dependencies.includes(item.id) && item.kind === LOREBOOK_AGENT_JOB_KIND);
        if (!predecessor || predecessor.status !== 'succeeded' || !predecessor.output?.cleanupDue) {
            return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
                output: { skipped: 'cleanup_not_due' } });
        }
    }
    const scheduler = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.SCHEDULER);
    const tracker = repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER);
    const messages = chats.getChat(run.chatId).messages || [];
    if (!manual && (settings.enabled === false || settings.routerEnabled === false)) {
        return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output: { skipped: 'disabled' } });
    }
    if (!manual && settings.routerPaused) {
        return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, output: { skipped: 'paused' } });
    }
    const cadence = dueForPass(messages, settings);
    if (!manual && !scheduledCleanup && !cadence.due) {
        return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
            output: { skipped: 'not_due', turns: cadence.userTurns } });
    }
    if (settings.routerBasicMode && manual?.mode !== 'scene') {
        throw new MultihogStateError('Legacy tag-based Lorebook mode is retired. Turn off Basic Mode to use the first-party Agent.',
            'LEGACY_LOREBOOK_MODE_UNSUPPORTED', 409);
    }
    if (!lore) throw new MultihogStateError('Lorebook repository is unavailable.', 'LOREBOOK_REPOSITORY_UNAVAILABLE', 503);
    const generationProfile = generationProfileFor(run, LOREBOOK_AGENT_JOB_KIND);
    resolveProviderEndpoint(generationProfile);
    const secrets = resolveGenerationSecrets(directories, generationProfile.secretRefs, { readSecret });
    const scopeId = String(settings.lorebookScopeId || run.chatId);
    if (manual && manual.scopeId !== scopeId) throw new MultihogStateError('The queued lore scope is unavailable.', 'LORE_SCOPE_CONFLICT', 409);
    if (manual?.mode === 'scene') return executeSceneArchive({ repository, lore, job, run, plan: manual, provider,
        profile: generationProfile, secrets });
    const catalog = visibleLorebookCatalog(lore.catalog({ scopeId }));
    const cleanup = manual?.mode === 'cleanup' ? manual : scheduledCleanup ? {
        candidates: selectLorebookCleanupCandidates(lore.readEntries(catalog.filter(row => !isWorldReportEntry(row))
            .map(row => row.id)).map(row => ({ id: row.id, revision: row.revision, content: row.entry.content })), settings),
    } : null;
    if (cleanup) {
        const candidates = lore.readEntries(cleanup.candidates.map(row => row.id));
        if (cleanup.candidates.some(row => !catalog.some(entry => entry.id === row.id)
            || !candidates.some(entry => entry.id === row.id && entry.revision === row.revision))) {
            throw new MultihogStateError('Cleanup targets changed after this task was queued.', 'LORE_SCOPE_CONFLICT', 409);
        }
        if (!cleanup.candidates.length) return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
            output: { skipped: 'no_cleanup_candidates', affectedIds: [] } });
    }
    const scope = lore.getScopeState(scopeId);
    const scopeBooks = lore.listScopeBooks(scopeId);
    const expectedBookRevisions = Object.fromEntries(scopeBooks.map(name => [name, lore.getBookRevision(name)]));
    const knownIds = new Set(catalog.map(row => row.id));
    const context = composeLorebookAgentContext({ lore, catalog, scope: scope.value, settings, messages });
    const { activeIds, unpinnedCount } = context;
    const categories = enabledCategories(settings);
    const keyring = buildKeyringText(catalog, activeIds);
    const { system: baseSystem, mechanicalContext, maxActivations } = composeLorebookAgentPrompt({ settings, manual: Boolean(manual), categories,
        npcBook: categoryBook('NPC', settings, catalog, scopeBooks, lore), locationBook: categoryBook('LOC', settings, catalog, scopeBooks, lore) });
    const system = cleanup ? `${baseSystem}\n\n${LOREBOOK_CLEANUP_INSTRUCTIONS}`
        : audit ? `${baseSystem}\n\n${LOREBOOK_FULL_AUDIT_INSTRUCTION}` : baseSystem;
    const user = [
        `## BUDGET STATUS\n${unpinnedCount} unpinned active entries; maximum ${maxActivations}. Pinned entries do not consume the cap.${unpinnedCount > maxActivations ? ' BUDGET VIOLATION: deactivate weaker entries in this commit.' : ''}`,
        `## ACTIVE MEMORY\n${context.activeMemory || 'None.'}`,
        `## NEWLY ACTIVATED THIS TURN\n${context.newlyActivated || 'None.'}`,
        `## ARCHIVE INDEX (COMPLETE INACTIVE CATALOG)\n${keyring || 'None.'}`,
        context.context,
        mechanicalContext,
        ...(tracker.value.playerCharacter ? [`## LINKED PLAYER CHARACTER (target: PC)\n${tracker.value.playerCharacter.bio || '(empty)'}`] : []),
        `## NARRATIVE ${audit ? `AUDIT (CHUNK ${chunkIndex + 1}/${audit.chunks.length})` : 'SINCE LAST PASS'}\n${(audit ? audit.chunks[chunkIndex].narrative
            : manual ? manual.narrative : storyWindow(messages, cadence.watermark, settings)) || '(none)'}`,
        ...(manual?.instruction ? [`## USER INSTRUCTION\n${manual.instruction}`] : []),
        ...(cleanup ? [`## SELECTED CLEANUP ENTRIES\n${cleanup.candidates.map(row => row.id).join('\n')}`] : []),
        ...(job.error?.code === 'LOREBOOK_AGENT_INVALID_ACTION' ? [
            `## PREVIOUS ATTEMPT\nThe previous action was rejected. Correct the validation error and submit a complete new action.\nValidation error: ${JSON.stringify(job.error.message)}`,
        ] : []),
    ].join('\n\n');
    const conversation = [{ role: 'system', content: system }, { role: 'user', content: user }];
    const passCount = Number(scheduler.value.routerCompletedPasses || 0) + 1;
    if (!cleanup && !manual && (!Number.isSafeInteger(passCount) || passCount < 1)) {
        throw new MultihogStateError('Lorebook automatic-pass count is invalid.', 'INVALID_SCHEDULER_STATE', 409);
    }
    const cleanupEvery = Math.max(0, Math.min(100, Math.floor(Number(settings.routerCleanupEvery ?? 15) || 0)));
    const automatic = !cleanup && !manual ? { passCount, cleanupDue: cleanupEvery > 0 && passCount % cleanupEvery === 0 } : null;
    const tools = toolDefinitions(categories, settings, Boolean(manual));
    if (cleanup) {
        const commit = tools.find(tool => tool.function.name === 'commit').function;
        commit.description = 'Atomically rewrite selected entries or consolidate true duplicates, preserving protected blocks. No other mutations are permitted.';
        commit.parameters.properties = Object.fromEntries(Object.entries(commit.parameters.properties)
            .filter(([key]) => ['rewrite', 'consolidate'].includes(key)));
        commit.parameters.additionalProperties = false;
    }
    const readIds = new Set();
    const profile = { ...generationProfile, config: { ...asObject(generationProfile.config), stream: false } };
    try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
            if (audit && measurePromptText(JSON.stringify({ conversation, tools })).textTokens > audit.contextTokens - 1000) {
                throw new MultihogStateError('The current lore/tool context exceeds the frozen audit budget. Stop this audit and queue a new one with a larger budget.',
                    'LOREBOOK_AGENT_CONTEXT_LIMIT', 413);
            }
            let content = '';
            let outputCharacters = 0;
            const calls = [];
            for await (const event of provider.dispatch({
                purpose: LOREBOOK_AGENT_JOB_KIND, runId: run.id, jobId: job.id,
                profile, secrets, messages: conversation, tools,
            })) {
                outputCharacters += event.type === 'delta' ? String(event.text || '').length
                    : event.type === 'tool_call' ? String(event.arguments || '').length : 0;
                if (outputCharacters > 2 * 1024 * 1024 || (event.type === 'tool_call' && calls.length >= 64)) {
                    throw new MultihogStateError('Lorebook Agent output exceeded its bounded tool budget.', 'LOREBOOK_AGENT_OUTPUT_LIMIT', 502);
                }
                if (event.type === 'delta' && event.text) content += event.text;
                if (event.type === 'tool_call') calls.push(event);
            }
            if (!calls.length) {
                const fallback = parseTextAction(content);
                if (fallback) calls.push(fallback);
            }
            if (!calls.length) throw new MultihogStateError('Lorebook Agent returned no action.', 'LOREBOOK_AGENT_NO_ACTION', 502);
            if (calls.some(call => call.name === 'commit') && calls.length !== 1) {
                throw new MultihogStateError('Commit must be the sole action in its tool round.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
            }
            const call = calls[0];
            if (call.name === 'commit') {
                const args = parseArguments(call);
                validateCommit(args);
                let prepared;
                if (cleanup) {
                    const operations = prepareLorebookCleanup({ args, candidates: cleanup.candidates, catalog, lore, readIds });
                    const removed = new Set(operations.flatMap(op => op.targetIds || []));
                    const scopeState = { ...scope.value };
                    for (const key of ['activeRouterKeys', 'activeWorldKeys', 'keywordActivatedKeys', 'pinnedRouterKeys']) {
                        if (Array.isArray(scopeState[key])) scopeState[key] = scopeState[key].filter(id => !removed.has(id));
                    }
                    prepared = { loreWrite: { operations, scopeState, expectedScopeRevision: scope.revision, expectedBookRevisions },
                        core: { trackerOperations: [], affectedCoreIds: [], initializedRelationshipCount: 0 } };
                } else {
                    prepared = prepareCommit(lore, args, settings, catalog, scope, scopeBooks, expectedBookRevisions, tracker, Boolean(manual));
                }
                return repository.completeJob({
                    jobId: job.id, leaseToken: job.leaseToken,
                    loreRepository: lore, loreWrite: prepared.loreWrite,
                    componentWrites: [...(cleanup || (audit && chunkIndex !== audit.chunks.length - 1) ? [] : [watermarkWrite(scheduler, messages, automatic)]), ...(prepared.core.trackerOperations.length
                        ? [{ component: MULTIHOG_COMPONENTS.TRACKER, expectedRevision: tracker.revision, operations: prepared.core.trackerOperations }] : [])],
                    output: { affectedCoreIds: prepared.core.affectedCoreIds, trackerChanged: prepared.core.trackerOperations.length > 0,
                        initializedRelationshipCount: prepared.core.initializedRelationshipCount,
                        ...(automatic || {}),
                        ...(audit ? { chunkIndex, chunkCount: audit.chunks.length } : {}) },
                });
            }
            const observations = [];
            const callIds = new Set();
            for (const [index, call] of calls.entries()) {
                const args = parseArguments(call);
                const callId = call.id || `call-${round}-${index}`;
                if (typeof callId !== 'string' || callId.length > 256 || callIds.has(callId)) {
                    throw new MultihogStateError('Tool call IDs must be unique bounded strings.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
                }
                callIds.add(callId);
                let observation;
                if (call.name === 'read_entry') {
                    const id = String(args.id || '');
                    if (!knownIds.has(id) || !visibleLorebookCatalog(lore.catalog({ scopeId })).some(row => row.id === id)) {
                        throw new MultihogStateError('read_entry requires an ID from this campaign catalog.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
                    }
                    const row = lore.readEntries([id])[0];
                    if (row) readIds.add(id);
                    observation = row ? `[${row.id}] ${row.entry.comment || row.id}\n${lorebookVisibleContent(row.entry.content, row.fields)}` : 'Entry not found.';
                } else if (call.name === 'grep_lore') {
                    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 512) {
                        throw new MultihogStateError('grep_lore requires one bounded search phrase.', 'LOREBOOK_AGENT_INVALID_ACTION', 502);
                    }
                    if (isConcatenatedNameDump(args.query)) {
                        observation = 'Do not search to establish existence. The archive index is the complete catalog.';
                    } else {
                        const current = new Set(visibleLorebookCatalog(lore.catalog({ scopeId })).map(row => row.id));
                        const hits = searchLorebookVisibleBodies(lore, catalog.filter(row => current.has(row.id)), args.query);
                        observation = hits.length ? hits.map(row => `[${row.id}] ${row.label}: ${row.excerpt}`).join('\n') : 'No body matches.';
                    }
                } else {
                    throw new MultihogStateError(`Unsupported Lorebook Agent tool: ${call.name}.`, 'LOREBOOK_AGENT_INVALID_ACTION', 502);
                }
                observations.push({ call, callId, observation });
            }
            conversation.push({ role: 'assistant', content: content || null, tool_calls: observations.map(({ call, callId }) => ({
                id: callId, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' },
            })) });
            conversation.push(...observations.map(({ callId, observation }) => ({ role: 'tool', tool_call_id: callId, content: observation })));
        }
    } catch (error) {
        if (error.code && error.code !== 'PROVIDER_DISPATCH_FAILED') throw error;
        throw new MultihogStateError(redactSecrets(error.message, secrets), error.code || 'LOREBOOK_AGENT_FAILED',
            error.status || 502, redactSecrets(error.details, secrets));
    }
    throw new MultihogStateError('Lorebook Agent exceeded its tool-turn limit.', 'LOREBOOK_AGENT_TURN_LIMIT', 502);
}
