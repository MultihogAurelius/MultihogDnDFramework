import { generationSettings } from './generation-settings.js';
/**
 * Server-owned CreateAreaMap: topology + assets via provider-dispatch, then
 * persist into the Locations book. Does not import router.js or llm-client.js.
 */

import { MULTIHOG_COMPONENTS } from '../../public/scripts/multihog/schema-registry.js';
import { isLocationMappingEnabled } from '../../public/scripts/extensions/multihog/src/state/section-enabled.js';
import {
    canonicalizeReciprocalConnectionDetails,
    dungeonSiteRootsMatch,
    findLatestDungeonLocation,
    formatDungeonMapForNarrator,
    getDungeonMessageText,
    getLocationLeaf,
    normalizeMapSiteKind,
    normalizeMapSiteThreat,
    locationContainsSiteRoot,
    defaultMapSiteThreat,
    parseDungeonMapDocument,
    pickActiveSiteForLocation,
    splitLocationSegments,
    stripCapturedDungeonMapsFromPrompt,
    validateDungeonMapArchitecture,
} from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import {
    DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT,
    DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT,
} from '../../public/scripts/extensions/multihog/map-architect-prompt.js';
import { parseMapArchitectResponse } from '../../public/scripts/extensions/multihog/map-architect-parser.js';
import { normalizeMapAttachment, resolveHostedCreationContext } from '../../public/scripts/extensions/multihog/map-hosting-context.js';
import { extractCurrentTimeStr } from '../../public/scripts/extensions/multihog/memo-processor.js';
import { loadArchitectSites, prepareArchitectMap, resolveArchitectResult } from './map-architect-persist.js';
import { commitNarratorTool } from './narrator-tool-store.js';
import { resolveArchitectInclusions, architectInclusionPrompt, architectInclusionErrors } from './map-architect-inclusions.js';
import { NARRATOR_LEASE_MS } from './narrator-executor.js';
import { redactSecrets, resolveGenerationSecrets, resolveProviderEndpoint } from './provider-dispatch.js';
import { generationProfileFor } from './generation-profile-selection.js';
import { collectModelText } from './model-text.js';
import { MultihogStateError } from './errors.js';
import { getJobGenerationRun } from './derived-rebuild.js';
import { architectReferenceContext, inferArchitectBrief } from './map-architect-brief.js';

export const CREATE_AREA_MAP_TOOL_NAME = 'CreateAreaMap';
const MAX_CORRECTION_ATTEMPTS = 1;

const CREATE_AREA_MAP_PARAMETERS = Object.freeze({
    type: 'object',
    properties: {
        site: { type: 'string', description: 'Name of the map being created. For a new dungeon/interior you are about to enter, invent this name now — it does not need to match the current Location footer. After the map is saved, copy this exact name into the footer. Never translate an already-mapped name.' },
        entrance: { type: 'string', description: 'Exact first area inside the new map: a gate, threshold, landing, door, square, or docks. Never translate it. Explicit offsite attachment leaves it UNREVEALED; active-location creation marks it VISITED.' },
        kind: { type: 'string', enum: ['DUNGEON', 'SETTLEMENT', 'INTERIOR'], description: 'DUNGEON = high-risk room-scale site. INTERIOR = significant lower-risk multi-room site. SETTLEMENT = city/town/village district-scale graph.' },
        scale: { type: 'string', enum: ['SMALL', 'MEDIUM', 'LARGE'], description: 'Geographic size, not danger. DUNGEON: SMALL 4-7 rooms, MEDIUM 7-12, LARGE 12-20. SETTLEMENT: SMALL 4-7 districts, MEDIUM 6-10, LARGE 8-14.' },
        threat: { type: 'string', enum: ['NONE', 'LOW', 'MODERATE', 'HIGH', 'DEADLY'], description: 'Site danger for occupancy and trap density. NONE forbids invented active danger. Independent of party level and scale.' },
        prompt: { type: 'string', description: 'Complete private map-generation guidance: purpose/history, topology, expected inhabitants or danger, tone, and anything that must not be contradicted. This can be detailed. Prompt facts do not by themselves grant player knowledge.' },
        brief_description: { type: 'string', description: 'Brief current description of the site (1–2 sentences: what it is, notable features, typical atmosphere). Stored as the Location CORE General field, and as parent SUBDUNGEON/SUBINTERIOR gateway detail. Do not copy the full prompt.' },
        attachTo: {
            type: 'object',
            additionalProperties: false,
            description: 'Optional structural address for a nested map. Use it from any player location. Omit it only for a standalone map or when deliberately using the active-cell shorthand.',
            properties: {
                site: { type: 'string', description: 'Exact canonical name/path of the existing parent map being edited.' },
                cell: { type: 'string', description: 'Exact existing AREA name on the parent map that receives the new map gateway. No BUILDING or asset is required.' },
            },
            required: ['site', 'cell'],
        },
        include: { type: 'array', items: { type: 'string' }, description: 'Optional only for first creation of a SETTLEMENT. Exact existing mapped DUNGEON/INTERIOR names to absorb as SUBDUNGEON/SUBINTERIOR peers.' },
    },
    required: ['site', 'entrance', 'kind', 'scale', 'threat', 'prompt', 'brief_description'],
});

const CREATE_AREA_MAP_DESCRIPTION = 'Create and save one private objective map. You are also a soft map editor: a map may be created and attached from anywhere, without moving the player and without first creating a BUILDING. For a standalone map, omit attachTo. For a nested map, set attachTo.site to the exact existing parent map and attachTo.cell to the exact parent AREA that receives the gateway. site names the new child map; attachTo.cell names where it belongs, so similar names such as Cellar Crypt and Cellar Crypt Dungeon remain different. Example: site="Cellar Crypt Dungeon", attachTo={site:"Malarkey Monument", cell:"Cellar Crypt"}. Request only DUNGEON, INTERIOR, or SETTLEMENT; runtime creates/promotes the appropriate SUB* gateway, canonical path, host metadata, and inactive-parent edit. Explicit attachTo never changes the Location footer or implies entry. Nesting is limited to three mapped levels. If attachTo is omitted while a mapped site is active, runtime may use the active cell as shorthand. Never create placeholder structures, move the party merely to authorize creation, map OBJECT props/wilderness/roads/districts, or call again after success. include[] remains creation-only for a new SETTLEMENT that absorbs exact standalone DUNGEON/INTERIOR peers.';

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

function architectSettings(repository, run) {
    return generationSettings(repository, run, [
        MULTIHOG_COMPONENTS.TRACKER,
    ]);
}

function mapArchitectFailure(message) {
    return new Error(`[MAP_ARCHITECT_ERROR — PRIVATE]\n${message}\nDo not call CreateAreaMap again in this turn. Preserve the established fiction and retry only after a later player turn.\n[/MAP_ARCHITECT_ERROR]`);
}

function wrapFailure(error) {
    const message = String(error?.message || error || 'Unknown failure');
    if (message.includes('MAP_ARCHITECT_ERROR') || message.includes('MAP_ARCHITECT_ATTACHMENT_ERROR')) return message;
    return mapArchitectFailure(message).message;
}

function kindBrief(kind) {
    if (kind === 'SETTLEMENT') return 'SETTLEMENT = the city/town/village as a whole, district-scale; ordinary structures are BUILDING assets, while zero to two strongly justified future peer sites may organically be SUBDUNGEON/SUBINTERIOR assets.';
    if (kind === 'INTERIOR') return 'INTERIOR = a significant low-risk multi-room site with a stable room graph.';
    return 'DUNGEON = a high-risk room-scale site; populate rooms fully.';
}

function topologyKindBrief(kind) {
    if (kind === 'SETTLEMENT') return 'SETTLEMENT = the city, town, village, or camp as a district-scale graph.';
    if (kind === 'INTERIOR') return 'INTERIOR = a significant low-risk multi-room site with a stable room graph.';
    return 'DUNGEON = a high-risk room-scale site with a complete hidden interior graph.';
}

function threatBrief(threat, kind) {
    if (normalizeMapSiteKind(kind) === 'SETTLEMENT') {
        return {
            NONE: 'NONE = peaceful civic occupancy with no invented active danger.',
            LOW: 'LOW = sleepy watch and civilian life; not a war zone.',
            MODERATE: 'MODERATE = normal garrison or street crime.',
            HIGH: 'HIGH = occupation, curfews, armed factions in several districts.',
            DEADLY: 'DEADLY = active siege, massacre, or open war in the streets.',
        }[threat] || 'Threat is site danger, not party level.';
    }
    return {
        NONE: 'NONE = no invented active danger.',
        LOW: 'LOW = mostly empty/abandoned; sparse hostiles and traps.',
        MODERATE: 'MODERATE = moderate occupancy; hostiles here and there; some traps and hazards; safe pauses are not too unlikely.',
        HIGH: 'HIGH = frequent hostiles, packs or patrols, traps on multiple routes.',
        DEADLY: 'DEADLY = dense overlapping threats and layered traps; still traversable.',
    }[threat] || 'Threat is site danger, not party level.';
}

function findExistingArchitectSite(sites, requestedSite, hostContext = null) {
    const records = Object.values(sites || {});
    if (!hostContext) {
        return records.find(record => dungeonSiteRootsMatch(record?.siteRoot, requestedSite));
    }
    const canonical = records.find(record => dungeonSiteRootsMatch(record?.siteRoot, hostContext.peerSite));
    if (canonical) return canonical;
    return records.find(record => {
        const document = record?.document || (record?.mapChunks?.length ? parseDungeonMapDocument(record.mapChunks[0], record.siteRoot).document : null);
        if (!document || !dungeonSiteRootsMatch(record.siteRoot, requestedSite)) return false;
        return !document.hostSite || document.hostSite === hostContext.hostSite;
    });
}

function topologyUserPrompt(args, context, currentLocation = '', hostContext = null, entranceKnowledge = 'VISITED') {
    return `CREATE ONE PRIVATE TOPOLOGY
Exact site root: ${args.site}
Entrance area: ${args.entrance}
Entrance knowledge: ${entranceKnowledge}${entranceKnowledge === 'UNREVEALED' ? ' (offsite structural creation; the party has not entered)' : ''}
Kind: ${args.kind} (${topologyKindBrief(args.kind)})
Scale: ${args.scale}
Threat: ${args.threat}
PRIVATE MAP-GENERATION PROMPT (does not grant player knowledge):
${args.prompt}
Attachment: ${args.attachTo ? `Create offsite and attach beneath map "${args.attachTo.site}" in exact cell "${args.attachTo.cell}". This is a structural edit only; do not move the party or infer that they entered.` : 'No explicit offsite attachment; runtime may use the active mapped cell as shorthand.'}
${hostContext?.topologyPromptContext || ''}
Live location footer: ${currentLocation || '(none yet)'}

LANGUAGE
Copy Exact site root and Entrance area character-for-character. Write every human-readable area name, geometry line, and route detail in that same language and script. Do not translate them into English. JSON keys, kebab-case IDs, and enums stay English.
Write each connection detail once as a direction-neutral description of the passage, then copy that exact string onto the reverse. Do not rewrite it from the other room.

RECENT STORY CONTEXT
${context || '(No additional recent context.)'}

USER-SELECTED REFERENCE CONTEXT
(none selected)

Output only the required JSON object. Follow the ${args.kind} instruction set.`;
}

function topologyCorrectionPrompt(args, context, priorOutput, parseError, errors, attempt, hostContext = null, entranceKnowledge = 'VISITED') {
    const issues = parseError
        ? [{ code: 'INVALID_JSON', path: '$', hint: parseError }]
        : errors.map(({ code, path, hint }) => ({ code, path, hint }));
    return `TOPOLOGY CORRECTION PASS ${attempt}
Your previous topology was rejected. Return the complete corrected topology object, not a patch.

Requested site: ${args.site}
Requested entrance: ${args.entrance}
Requested entrance knowledge: ${entranceKnowledge}
Requested kind: ${args.kind} (${topologyKindBrief(args.kind)})
Scale: ${args.scale}
Threat: ${args.threat}
PRIVATE MAP-GENERATION PROMPT (does not grant player knowledge):
${args.prompt}
${hostContext?.topologyPromptContext || ''}

VALIDATION ERRORS
${JSON.stringify(issues, null, 2)}

PREVIOUS OUTPUT
${priorOutput}

RECENT STORY CONTEXT
${context || '(No additional recent context.)'}

Output only the corrected topology JSON object. Follow the ${args.kind} instruction set.`;
}

function lockedTopologyForPrompt(document) {
    return {
        version: document.version,
        site: document.site,
        kind: document.kind,
        threat: document.threat,
        areas: document.areas,
    };
}

function assetsUserPrompt(args, topology, context, currentTime = '', hostContext = null, includeManifest = []) {
    return `POPULATE ONE LOCKED PRIVATE MAP
Exact site root: ${args.site}
Kind: ${args.kind} (${kindBrief(args.kind)})
Scale: ${args.scale}
Threat: ${args.threat} (${threatBrief(args.threat, args.kind)})
PRIVATE MAP-GENERATION PROMPT (does not grant player knowledge):
${args.prompt}
${hostContext?.promptContext || ''}
${architectInclusionPrompt(includeManifest)}
Current in-world time (authoritative): ${currentTime || 'Unknown'}

LOCKED TOPOLOGY — copy area IDs exactly; do not alter or reproduce this structure in the response:
${JSON.stringify(lockedTopologyForPrompt(topology), null, 2)}

RECENT STORY CONTEXT
${context || '(No additional recent context.)'}

USER-SELECTED REFERENCE CONTEXT
(none selected)

Output exactly {"assets":[...]} and nothing else.`;
}

function assetsCorrectionPrompt(args, topology, context, priorOutput, parseError, errors, attempt, currentTime = '', hostContext = null, includeManifest = []) {
    const issues = parseError
        ? [{ code: 'INVALID_JSON', path: '$', hint: parseError }]
        : errors.map(({ code, path, hint }) => ({ code, path, hint }));
    return `CONTENT CORRECTION PASS ${attempt}
Your previous placement payload was rejected. Return the complete corrected {"assets":[...]} object, not a patch and not the topology.

Requested site: ${args.site}
Requested kind: ${args.kind}
Scale: ${args.scale}
Threat: ${args.threat} (${threatBrief(args.threat, args.kind)})
PRIVATE MAP-GENERATION PROMPT (does not grant player knowledge):
${args.prompt}
${hostContext?.promptContext || ''}
${architectInclusionPrompt(includeManifest)}
Current in-world time: ${currentTime || 'Unknown'}

LOCKED TOPOLOGY
${JSON.stringify(lockedTopologyForPrompt(topology), null, 2)}

VALIDATION ERRORS
${JSON.stringify(issues, null, 2)}

PREVIOUS OUTPUT
${priorOutput}

RECENT STORY CONTEXT
${context || '(No additional recent context.)'}

Output exactly {"assets":[...]} and nothing else.`;
}

function envelopeErrors(value, allowedKeys, requiredKey, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const errors = Object.keys(value)
        .filter(key => !allowedKeys.includes(key))
        .map(key => ({ code: 'UNKNOWN_FIELD', path: `$.${key}`, hint: `${label} output must not contain "${key}".` }));
    if (!(requiredKey in value)) {
        errors.push({ code: 'MISSING_FIELD', path: `$.${requiredKey}`, hint: `${label} output must contain ${requiredKey}.` });
    }
    return errors;
}

function conciseIssues(issues) {
    return (issues || []).slice(0, 12).map(issue => `${issue.code} at ${issue.path}: ${issue.hint}`).join('; ');
}

function existingResult(siteRecord) {
    const document = siteRecord.document || parseDungeonMapDocument(siteRecord.mapChunks[0], siteRecord.siteRoot).document;
    return `[MAP_ARCHITECT_RESULT — PRIVATE]\nA map for ${siteRecord.siteRoot} was already attached. Reuse it; do not create or replace it.\n\n${formatDungeonMapForNarrator(document)}\n\nKeep unseen facts private and continue narration from the player-observable entrance.\n[/MAP_ARCHITECT_RESULT]`;
}

function successResult(saved, args, hostContext) {
    const status = saved.existing ? 'A concurrent map already existed and was preserved.' : `Map saved to ${saved.entryId}.`;
    const continuation = hostContext?.explicit
        ? 'This was an offsite structural edit. Do not move the player, change the Location footer, or narrate entry into the new map.'
        : `Continue narration from ${args.entrance}; reveal only what the player can perceive. Once they enter, copy this exact site name into the Location footer: "${args.site}".`;
    return `[MAP_ARCHITECT_RESULT — PRIVATE]\n${status}\nTreat this as objective current canon. Do not expose unseen facts.\n\n${formatDungeonMapForNarrator(saved.document)}\n\n${continuation}\n[/MAP_ARCHITECT_RESULT]`;
}

function lookbackTurns(settings) {
    const configured = Number(settings?.mapArchitectLookback);
    if (Number.isFinite(configured)) return Math.max(0, Math.min(100, Math.floor(configured)));
    return 12;
}

function recentStory(messages, lookback, dungeonState) {
    const chat = Array.isArray(messages) ? messages : [];
    if (lookback <= 0) return '';
    const recent = chat.slice(-Math.max(0, lookback)).map(message => ({
        ...message,
        content: Array.isArray(message?.content)
            ? message.content.map(part => (part && typeof part === 'object' ? { ...part } : part))
            : message?.content,
    }));
    stripCapturedDungeonMapsFromPrompt(recent, dungeonState);
    return recent.map(message => {
        const body = getDungeonMessageText(message).trim();
        if (!body) return '';
        const role = message?.is_user ? 'PLAYER' : 'NARRATOR';
        return `${role}: ${body}`;
    }).filter(Boolean).join('\n\n');
}

function currentTimeFrom(settings) {
    const memoTimeMatch = settings.currentMemo?.match(/\[TIME\]([\s\S]*?)\[\/TIME\]/i);
    return memoTimeMatch ? extractCurrentTimeStr(memoTimeMatch[1]) : '';
}

function renewLease(context) {
    const { repository, job } = context;
    if (!repository?.renewJobLease || !job?.id || !job?.leaseToken) return;
    repository.renewJobLease({ jobId: job.id, leaseToken: job.leaseToken, leaseMs: NARRATOR_LEASE_MS });
}

/**
 * Run CreateAreaMap inside the Narrator tool loop. Failures return a private
 * error string; they must not fail the Narrator job.
 */
export async function executeCreateAreaMapTool(rawArgs, context = {}) {
    try {
        context.signal?.throwIfAborted();
        return await runCreateAreaMap(rawArgs, context);
    } catch (error) {
        context.signal?.throwIfAborted();
        return wrapFailure(error);
    }
}

/** Manual creation uses the same workflow, but errors hold its required barrier. */
export async function executeManualArchitectJob(context) {
    const { repository, lore, job } = context;
    const reportProgress = stage => repository.recordGenerationActivity({ job, source: 'map-architect', stage });
    const run = getJobGenerationRun(repository, job);
    const plan = run.promptSnapshot?.manualArchitect;
    if (!plan || !lore) throw new MultihogStateError('The queued Map Architect intent is unavailable.', 'MAP_ARCHITECT_PLAN_REQUIRED', 409);
    const mapCurrentLocation = plan.args.mode === 'current';
    const loreChecks = { expectedScopeRevision: plan.scopeRevision, expectedScopeBookIds: plan.bookIds,
        expectedBookRevisions: plan.bookRevisions };
    const componentChecks = [{ component: MULTIHOG_COMPONENTS.TRACKER, expectedRevision: plan.trackerRevision }];
    const verify = () => {
        const books = repository.database.prepare('SELECT lorebook_id FROM scope_books WHERE scope_id = ? ORDER BY lorebook_id')
            .all(plan.scopeId).map(row => Number(row.lorebook_id));
        if (String(architectSettings(repository, run).lorebookScopeId || run.chatId) !== plan.scopeId
            || lore.getScopeState(plan.scopeId).revision !== plan.scopeRevision
            || repository.getComponent('campaign', run.chatId, MULTIHOG_COMPONENTS.TRACKER).revision !== plan.trackerRevision
            || JSON.stringify(books) !== JSON.stringify(plan.bookIds)
            || Object.entries(plan.bookRevisions).some(([name, revision]) => lore.getBookRevision(name) !== revision)) {
            throw new MultihogStateError('Map Architect inputs changed after queueing.', 'REVISION_CONFLICT', 409);
        }
    };
    verify();
    const complete = prepared => {
        context.signal?.throwIfAborted();
        return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken, componentChecks, loreChecks,
            loreRepository: lore, loreWrite: prepared.loreWrite ? { ...prepared.loreWrite,
                expectedScopeRevision: plan.scopeRevision } : null,
            output: { ok: true, siteRoot: prepared.document.site, createdMap: prepared.created,
                existing: prepared.existing === true, changed: Boolean(prepared.loreWrite?.operations.length),
                entryId: prepared.entryId.startsWith('$created:') ? null : prepared.entryId,
                createdRootOperationIndex: prepared.entryId.startsWith('$created:') ? Number(prepared.entryId.slice(9)) : null } });
    };
    try {
        const settings = architectSettings(repository, run);
        if (!isLocationMappingEnabled(settings)) throw new MultihogStateError(
            'Persistent Maps is disabled. No map was generated or saved.', 'MAP_ARCHITECT_DISABLED', 409);
        const references = architectReferenceContext(lore, plan);
        let args = plan.args;
        if (args.mode === 'infer' || mapCurrentLocation) {
            const loaded = loadArchitectSites(lore, plan.scopeId);
            const lookback = args.lookback ?? lookbackTurns(settings);
            const { messages } = context.chats.getChat(run.chatId);
            const story = recentStory(messages, lookback, { sites: loaded.sites });
            const currentLocation = mapCurrentLocation ? findLatestDungeonLocation(messages) : '';
            renewLease(context);
            reportProgress('brief');
            args = await inferArchitectBrief({ ...context, run }, { plan, story, references, lookback, currentLocation });
            verify();
        }
        return await runCreateAreaMap(args, { ...context, run, reportProgress, completeMap: complete,
            referenceContext: references, manualCreation: true, mapCurrentLocation });
    } catch (error) {
        context.signal?.throwIfAborted();
        if (error instanceof MultihogStateError) throw error;
        throw new MultihogStateError(wrapFailure(error), 'MAP_ARCHITECT_EXECUTION_FAILED', 502);
    }
}

function commitPreparedMap(context, plan, args, hostContext) {
    if (context.completeMap) return context.completeMap(plan);
    return commitNarratorTool(context.repository, { job: context.job, call: context.toolCall, lore: context.lore,
        loreWrite: plan.loreWrite, renderResult: result => successResult(resolveArchitectResult(plan, result), args, hostContext) });
}

function withArchitectReferences(prompt, context) {
    if (!context.referenceContext) return prompt;
    return `${prompt.replace('\n\nUSER-SELECTED REFERENCE CONTEXT\n(none selected)\n', '\n')}\n\n${context.referenceContext}`;
}

async function runCreateAreaMap(rawArgs, context) {
    const { repository, chats, lore, provider, directories, readSecret, run, job } = context;
    if (!run) throw mapArchitectFailure('CreateAreaMap requires an active Narrator run.');
    const settings = architectSettings(repository, run);
    if (!isLocationMappingEnabled(settings)) {
        throw mapArchitectFailure('Persistent Maps is disabled in Components. No map was generated or saved.');
    }
    const include = Array.isArray(rawArgs?.include)
        ? [...new Set(rawArgs.include.map(item => text(item)).filter(Boolean))]
        : [];
    const args = {
        site: text(rawArgs?.site),
        entrance: text(rawArgs?.entrance),
        prompt: text(rawArgs?.prompt),
        briefDescription: text(rawArgs?.brief_description),
        kind: normalizeMapSiteKind(rawArgs?.kind),
        scale: text(rawArgs?.scale || 'MEDIUM').toUpperCase(),
        threat: normalizeMapSiteThreat(rawArgs?.threat, defaultMapSiteThreat(rawArgs?.kind)),
        attachTo: normalizeMapAttachment(rawArgs?.attachTo),
    };
    if (!args.site || !args.entrance || !args.prompt || !args.briefDescription) {
        throw mapArchitectFailure('site, entrance, prompt, and brief_description are required. Establish those facts before a later attempt.');
    }
    if (!['SMALL', 'MEDIUM', 'LARGE'].includes(args.scale)) args.scale = 'MEDIUM';
    const loaded = loadArchitectSites(lore, settings.lorebookScopeId || run.chatId,
        settings.routerCampaignPrefix ? `${settings.routerCampaignPrefix}_Locations` : 'Locations');
    const messages = chats?.getChat?.(run.chatId)?.messages || [];
    const currentLocation = findLatestDungeonLocation(messages);
    let hostLocation = context.manualCreation ? '' : currentLocation;
    if (context.mapCurrentLocation && currentLocation) {
        const sites = Object.values(loaded.sites);
        const mappedTarget = pickActiveSiteForLocation(
            sites.filter(site => dungeonSiteRootsMatch(getLocationLeaf(site.siteRoot), args.site)), currentLocation);
        if (mappedTarget) {
            context.reportProgress?.('reuse');
            return context.completeMap({ entryId: mappedTarget.entryId, created: false, existing: true, document: mappedTarget.document });
        }
        const active = pickActiveSiteForLocation(sites, currentLocation);
        const segments = splitLocationSegments(currentLocation);
        const targetIndex = segments.lastIndexOf(args.site);
        if (active && targetIndex > 0 && locationContainsSiteRoot(segments.slice(0, targetIndex).join(' :: '), active.siteRoot)) {
            hostLocation = currentLocation;
        }
    }
    const hostContext = resolveHostedCreationContext(loaded, hostLocation, args);
    const entranceKnowledge = hostContext?.explicit || (context.manualCreation && !context.mapCurrentLocation
        && !locationContainsSiteRoot(currentLocation, args.site))
        ? 'UNREVEALED' : 'VISITED';
    const existing = findExistingArchitectSite(loaded.sites, args.site, hostContext);
    const includeManifest = resolveArchitectInclusions(include, loaded.sites, { kind: args.kind, existing, hostContext });
    const existingDoc = existing?.document || (existing?.mapChunks?.length ? parseDungeonMapDocument(existing.mapChunks[0], existing.siteRoot).document : null);
    if (existingDoc) {
        context.reportProgress?.('reuse');
        if (hostContext) {
            const plan = prepareArchitectMap({
                lore,
                prefix: settings.routerCampaignPrefix,
                siteRoot: args.site,
                mapDocument: existingDoc,
                locationCore: args.briefDescription,
                locationKeys: rawArgs.locationKeys,
                hostContext,
                scopeId: String(settings.lorebookScopeId || run.chatId),
                settings,
                inspected: loaded,
            });
            return commitPreparedMap(context, plan, args, hostContext);
        }
        if (context.completeMap) return context.completeMap({ entryId: existing.entryId, created: false, existing: true,
            document: existingDoc });
        return existingResult(existing);
    }

    const generationProfile = generationProfileFor(run, 'map-architect');
    resolveProviderEndpoint(generationProfile);
    const secrets = resolveGenerationSecrets(directories, generationProfile.secretRefs, { readSecret });
    const profile = {
        ...generationProfile,
        config: { ...asObject(generationProfile.config), stream: false },
    };
    const story = recentStory(messages, rawArgs.lookback ?? lookbackTurns(settings), { sites: loaded.sites });
    const currentTime = currentTimeFrom(settings);
    const architectureOpts = {
        site: args.site,
        entrance: args.entrance,
        entranceKnowledge,
        scale: args.scale,
        kind: args.kind,
        threat: args.threat,
    };

    let topologyPrompt = topologyUserPrompt(args, story, currentLocation, hostContext, entranceKnowledge);
    let topology = null;
    let topologyIssues = [];
    for (let attempt = 0; attempt <= MAX_CORRECTION_ATTEMPTS; attempt++) {
        renewLease(context);
        context.reportProgress?.(attempt ? 'topology-correction' : 'topology');
        let output = '';
        try {
            output = await collectModelText(provider, {
                purpose: 'map-architect:topology', runId: run.id, jobId: job.id,
                profile, secrets, signal: context.signal, messages: [
                    { role: 'system', content: DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT },
                    { role: 'user', content: withArchitectReferences(topologyPrompt, context) },
                ],
            }, { errorPrefix: 'MAP_ARCHITECT' });
        } catch (error) {
            throw mapArchitectFailure(redactSecrets(error.message, secrets));
        }
        const parsed = parseMapArchitectResponse(output);
        if (parsed.value?.areas) canonicalizeReciprocalConnectionDetails(parsed.value.areas);
        const envelope = envelopeErrors(parsed.value, ['version', 'site', 'kind', 'threat', 'areas'], 'areas', 'Topology');
        const candidate = parsed.value && !envelope.length
            ? {
                version: parsed.value.version,
                site: parsed.value.site,
                kind: parsed.value.kind,
                threat: parsed.value.threat,
                areas: parsed.value.areas,
                assets: [],
            }
            : null;
        const validation = candidate
            ? validateDungeonMapArchitecture(candidate, architectureOpts)
            : { valid: false, errors: [] };
        if (validation.valid) {
            topology = validation.document;
            break;
        }
        topologyIssues = parsed.error
            ? [{ code: 'INVALID_JSON', path: '$', hint: parsed.error }]
            : [...envelope, ...validation.errors];
        if (attempt < MAX_CORRECTION_ATTEMPTS) {
            topologyPrompt = topologyCorrectionPrompt(args, story, output, parsed.error, topologyIssues, attempt + 1, hostContext, entranceKnowledge);
        }
    }
    if (!topology) {
        throw mapArchitectFailure(`The architect could not produce a valid connected topology after ${MAX_CORRECTION_ATTEMPTS + 1} attempts. Nothing was saved. Problems: ${conciseIssues(topologyIssues)}`);
    }

    const placementSystem = text(settings.mapArchitectSystemPrompt) || DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT;
    let placementPrompt = assetsUserPrompt(args, topology, story, currentTime, hostContext, includeManifest);
    let completedMap = null;
    let placementIssues = [];
    for (let attempt = 0; attempt <= MAX_CORRECTION_ATTEMPTS; attempt++) {
        renewLease(context);
        context.reportProgress?.(attempt ? 'placement-correction' : 'placement');
        let output = '';
        try {
            output = await collectModelText(provider, {
                purpose: 'map-architect:placement', runId: run.id, jobId: job.id,
                profile, secrets, signal: context.signal, messages: [
                    { role: 'system', content: placementSystem },
                    { role: 'user', content: withArchitectReferences(placementPrompt, context) },
                ],
            }, { errorPrefix: 'MAP_ARCHITECT' });
        } catch (error) {
            throw mapArchitectFailure(redactSecrets(error.message, secrets));
        }
        const parsed = parseMapArchitectResponse(output);
        const envelope = envelopeErrors(parsed.value, ['assets'], 'assets', 'Content placement');
        const candidate = parsed.value && !envelope.length
            ? { ...lockedTopologyForPrompt(topology), assets: parsed.value.assets }
            : null;
        const validation = candidate
            ? validateDungeonMapArchitecture(candidate, architectureOpts)
            : { valid: false, errors: [] };
        const inclusionErrors = validation.valid ? architectInclusionErrors(validation.document, includeManifest) : [];
        if (validation.valid && !inclusionErrors.length) {
            completedMap = validation.document;
            break;
        }
        placementIssues = parsed.error
            ? [{ code: 'INVALID_JSON', path: '$', hint: parsed.error }]
            : [...envelope, ...validation.errors, ...inclusionErrors];
        if (attempt < MAX_CORRECTION_ATTEMPTS) {
            placementPrompt = assetsCorrectionPrompt(args, topology, story, output, parsed.error, placementIssues, attempt + 1, currentTime, hostContext, includeManifest);
        }
    }
    if (!completedMap) {
        throw mapArchitectFailure(`The architect produced valid topology but could not place valid contents after ${MAX_CORRECTION_ATTEMPTS + 1} attempts. Nothing was saved. Problems: ${conciseIssues(placementIssues)}`);
    }
    context.reportProgress?.('save');
    const plan = prepareArchitectMap({
        lore,
        prefix: settings.routerCampaignPrefix,
        siteRoot: args.site,
        mapDocument: completedMap,
        locationCore: args.briefDescription,
        locationKeys: rawArgs.locationKeys,
        hostContext,
        scopeId: String(settings.lorebookScopeId || run.chatId),
        settings,
        inspected: loaded,
        includeManifest,
    });
    return commitPreparedMap(context, plan, args, hostContext);
}

export function createCreateAreaMapTool() {
    return {
        definition: {
            type: 'function',
            function: {
                name: CREATE_AREA_MAP_TOOL_NAME,
                description: CREATE_AREA_MAP_DESCRIPTION,
                parameters: CREATE_AREA_MAP_PARAMETERS,
            },
        },
        description: CREATE_AREA_MAP_DESCRIPTION,
        parameters: CREATE_AREA_MAP_PARAMETERS,
        execute: (args, context) => executeCreateAreaMapTool(args, context),
    };
}
