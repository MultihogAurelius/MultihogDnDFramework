import { DEFAULT_MAP_ARCHITECT_BRIEF_SYSTEM_PROMPT } from '../../public/scripts/extensions/multihog/map-architect-prompt.js';
import { parseMapArchitectResponse } from '../../public/scripts/extensions/multihog/map-architect-parser.js';
import { splitLocationSegments } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { collectModelText } from './model-text.js';
import { generationProfileFor } from './generation-profile-selection.js';
import { resolveProviderEndpoint, resolveGenerationSecrets, redactSecrets } from './provider-dispatch.js';
import { validateManualArchitectOptions } from './manual-architect-plan.js';
import { formatEntityBody } from '../lorebooks/entity-fields.js';
import { MultihogStateError } from './errors.js';
import crypto from 'node:crypto';

/** Explicit scoped book identities, read from SQLite, never browser-supplied bodies. */
export function architectReferenceContext(lore, plan) {
    const characters = plan.characterReferences || [];
    const expected = new Set(plan.args.referenceCharacterIds || []);
    if (!Array.isArray(characters) || characters.length !== expected.size
        || new Set(characters.map(reference => reference?.id)).size !== expected.size
        || characters.some(reference => !expected.has(reference?.id) || typeof reference.text !== 'string'
            || Buffer.byteLength(reference.text) > 256 * 1024
            || crypto.createHash('sha256').update(reference.text).digest('hex') !== reference.checksum)) {
        throw new MultihogStateError('Queued character references failed their checksum.', 'MAP_ARCHITECT_CHARACTER_SNAPSHOT_CORRUPT', 503);
    }
    const selected = new Set(plan.args.referenceBookIds || []);
    const names = Object.entries(plan.bookRevisions).filter(([name]) => {
        const book = lore.database.prepare('SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE').get(name);
        return book && selected.has(Number(book.id));
    }).map(([name]) => name);
    if (names.length !== selected.size) throw new MultihogStateError('Selected map reference is unavailable.', 'MAP_ARCHITECT_REFERENCE_CONFLICT', 409);
    const sections = names.map(name => {
        const ids = lore.catalog({ bookNames: [name] }).map(row => row.id);
        const entries = lore.readEntries(ids)
            .map(row => ({ label: row.entry.comment || row.entry.uid, body: formatEntityBody(row.fields, row.entry.content).trim() }))
            .filter(item => item.body)
            .map(item => `#### ${item.label}\n${item.body}`)
            .join('\n\n');
        return entries ? `### LOREBOOK: ${name}\n${entries}` : '';
    }).filter(Boolean);
    sections.push(...characters.map(reference => reference.text).filter(Boolean));
    return sections.length ? `USER-SELECTED REFERENCE CONTEXT\nTreat this as established canon for this map. Use it to ground the place, but do not force every referenced person, object, or event into the map.\n\n${sections.join('\n\n')}` : '';
}

/** Inference and creation share one required job; no intermediate browser round trip. */
export async function inferArchitectBrief(context, { plan, story, references, lookback, currentLocation = '' }) {
    const { run, job, provider, directories, readSecret, lore, signal } = context;
    const intent = plan.args;
    const mapCurrentLocation = intent.mode === 'current';
    const locationSegments = splitLocationSegments(currentLocation);
    if (mapCurrentLocation && !locationSegments.length && !story) {
        throw new MultihogStateError('No current location could be identified. Include recent story or use a named location.',
            'MAP_ARCHITECT_CURRENT_LOCATION_UNAVAILABLE', 409);
    }
    const locationRow = intent.siteId ? lore.readEntries([intent.siteId])[0] : null;
    const locationText = locationRow ? formatEntityBody(locationRow.fields, locationRow.entry.content).trim() : '';
    const profile = generationProfileFor(run, 'map-architect');
    resolveProviderEndpoint(profile);
    const secrets = resolveGenerationSecrets(directories, profile.secretRefs, { readSecret });
    const siteRequest = mapCurrentLocation ? `MAP THE PARTY'S CURRENT LOCATION
Latest narrator location footer: ${currentLocation || '(none)'}
${locationSegments.length
        ? `Choose the most specific named site that can hold a coherent map. Copy its name exactly from this list of footer segments: ${JSON.stringify(locationSegments)}. Treat individual rooms as areas of their enclosing site and districts as areas of their settlement. A named office or headquarters can be a room-scale INTERIOR even if it is small.`
        : 'Use the latest scene in RECENT STORY to identify where the party is now. Copy the established name of the current site from the narration.'}
Preserve established facts. Carry the exact names of known rooms and any established connections into the generation prompt. Infer plausible layout, purpose, inhabitants, and everyday features from the current site and campaign context where the story leaves gaps. Use the optional user brief as additional guidance for this site.
Include the chosen name in the "site" field. If no current site can be identified, return exactly {"site":null}.` : `FILL CREATE_AREA_MAP FIELDS
Exact site root (locked, copy character-for-character): ${intent.site}`;
    const user = `${siteRequest}

USER BRIEF
${intent.instruction || '(none)'}

LOCATION LORE
${locationText || '(No location lore entry.)'}

RECENT STORY CONTEXT (${lookback} messages${lookback === 0 ? '; vacuum — do not invent from chat' : ''})
${story || '(No additional recent context.)'}

${references || 'USER-SELECTED REFERENCE CONTEXT\n(none selected)'}

Infer entrance, kind, scale, threat, a complete private generation prompt, a brief description, and optional extra keywords as the GM would before calling CreateAreaMap.
SETTLEMENT = the city/town/village as a whole. DUNGEON = a high-risk room graph. INTERIOR = a significant lower-risk multi-room site such as a palace, headquarters, monastery, safehouse, or recurring base.
${intent.kind ? `The requested kind is locked: ${intent.kind}.` : ''}
Do not include the site name in keywords. Output only the JSON object.`;
    try {
        const text = await collectModelText(provider, { purpose: 'map-architect:brief', runId: run.id, jobId: job.id, signal,
            profile: { ...profile, config: { ...profile.config, stream: false,
                max_tokens: Math.min(4000, Math.max(1000, Number(profile.config?.max_tokens) || 4000)) } }, secrets,
            messages: [{ role: 'system', content: DEFAULT_MAP_ARCHITECT_BRIEF_SYSTEM_PROMPT }, { role: 'user', content: user }] },
        { errorPrefix: 'MAP_ARCHITECT_BRIEF', maxOutputBytes: 64 * 1024 });
        const parsed = parseMapArchitectResponse(text).value;
        if (mapCurrentLocation && parsed?.site === null && Object.keys(parsed).length === 1) {
            throw new MultihogStateError('No current location could be identified. Include more recent story or use a named location.',
                'MAP_ARCHITECT_CURRENT_LOCATION_UNAVAILABLE', 409);
        }
        const allowed = ['entrance', 'kind', 'scale', 'threat', 'prompt', 'brief_description', 'keywords'];
        if (mapCurrentLocation) allowed.push('site');
        const site = mapCurrentLocation ? parsed?.site : intent.site;
        if (!parsed || Object.keys(parsed).some(key => !allowed.includes(key))
            || (mapCurrentLocation && (typeof site !== 'string' || !site.trim() || /[\r\n]/.test(site)
                || (locationSegments.length ? !locationSegments.includes(site) : splitLocationSegments(site)[0] !== site || !story.includes(site))))
            || (parsed.keywords !== undefined && (!Array.isArray(parsed.keywords) || parsed.keywords.length > 5
                || parsed.keywords.some(key => typeof key !== 'string' || !key.trim())))) {
            throw new MultihogStateError('Map Architect returned an invalid brief.', 'MAP_ARCHITECT_BRIEF_INVALID', 502);
        }
        const { keywords, ...args } = parsed;
        const validated = validateManualArchitectOptions({ ...args, site,
            ...(intent.kind ? { kind: intent.kind } : {}), referenceBookIds: intent.referenceBookIds, lookback });
        return { ...validated, requireNew: intent.requireNew === true,
            locationKeys: [...new Set([...(intent.locationKeys || []), ...(keywords || [])])].filter(key => key !== site).slice(0, 6) };
    } catch (error) {
        signal?.throwIfAborted();
        throw new MultihogStateError(redactSecrets(error.message, secrets),
            error.code === 'INVALID_AGENT_OPTIONS' ? 'MAP_ARCHITECT_BRIEF_INVALID' : error.code || 'MAP_ARCHITECT_BRIEF_FAILED',
            error.code === 'INVALID_AGENT_OPTIONS' ? 502 : error.status || 502);
    }
}
