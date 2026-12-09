import crypto from 'node:crypto';
import { MultihogStateError } from './errors.js';
import { validateNpcDraft } from './npc-creation.js';
import { snapshotBiographyCharacter } from './map-architect-character-references.js';
import { loadPromptSources } from './prompt-sources.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { DEFAULT_NPC_SECTIONS } from '../../public/scripts/extensions/multihog/src/state/schema-sections.js';
import { NEW_NPC_NAMING_RULE } from '../../public/scripts/extensions/multihog/src/state/defaults.js';
import { parseGeneratedBiography } from './biography-generation.js';
import { resolveNpcCategoryInstruction } from '../../public/scripts/multihog/npc-card-preferences.js';
import { formatEntityBody, readEntryFields } from '../lorebooks/entity-fields.js';

const fail = message => { throw new MultihogStateError(message, 'INVALID_NPC_GENERATION_INTENT', 400); };
const normalize = value => String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function validateNpcSource(source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) fail('An inspected native card or library record is required.');
    if (source.type === 'native') {
        if (Object.keys(source).some(key => !['type', 'ownerId', 'checksum'].includes(key))
            || !uuid.test(source.ownerId || '') || !/^[0-9a-f]{64}$/.test(source.checksum || '')) fail('Native NPC sources require an immutable owner and inspected checksum.');
    } else if (source.type === 'library') {
        if (Object.keys(source).some(key => !['type', 'id'].includes(key)) || typeof source.id !== 'string' || !source.id.trim()
            || source.id.length > 200) fail('Library NPC sources require a bounded record ID.');
    } else fail('Unsupported NPC source.');
}

export function readNpcSource(database, userRoot, source) {
    validateNpcSource(source);
    if (source.type === 'native') {
        const card = snapshotBiographyCharacter(database, { root: userRoot }, source.ownerId, source.checksum);
        const parts = [card.description, card.personality && !card.description.includes(card.personality) ? card.personality : ''].filter(Boolean);
        if (!parts.some(part => part.trim())) fail('The selected native card has no NPC identity text.');
        return validateNpcDraft({ name: card.name, content: `[CORE]\n${parts.join('\n\n')}\n[/CORE]`,
            keywords: [...new Set([card.name, card.name.split(/\s+/)[0]])] });
    }
    const global = database.prepare(`SELECT payload FROM multihog_components WHERE scope_type = 'global'
        AND scope_id = 'current' AND component_name = 'global-config'`).get();
    const records = JSON.parse(global?.payload || '{}').npcLibrary || [];
    if (!Array.isArray(records)) fail('The committed NPC library is malformed.');
    const matches = records.filter(record => record?.id === source.id);
    if (matches.length !== 1) fail('The selected NPC library record is unavailable or ambiguous.');
    const record = matches[0];
    if (typeof record.content !== 'string' || !record.content.trim()) fail('The selected NPC library identity is empty or malformed.');
    const original = record.content;
    const content = original.match(/\[CORE\][\s\S]*?\[\/CORE\]/i)?.[0] || `[CORE]\n${original}\n[/CORE]`;
    return validateNpcDraft({ name: record.name, content, keywords: record.keys?.length ? record.keys : [record.name] });
}

export function validateNpcGenerationIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)
        || !['npc-minimal-review', 'npc-adapt', 'npc-freeform', 'npc-archetype'].includes(intent.kind)) fail('An explicit NPC generation intent is required.');
    const imported = ['npc-minimal-review', 'npc-adapt'].includes(intent.kind);
    const allowed = imported ? ['kind', 'source'] : ['kind', 'name', 'concept', ...(intent.kind === 'npc-archetype' ? ['archetype'] : [])];
    if (Object.keys(intent).some(key => !allowed.includes(key))) fail('NPC generation accepts intent fields, never browser prompts or campaign bodies.');
    if (imported) return validateNpcSource(intent.source);
    if (typeof intent.name !== 'string' || intent.name.length > 200 || /[\x00-\x1f]/.test(intent.name)
        || typeof intent.concept !== 'string' || intent.concept.length > 32_000
        || (intent.kind === 'npc-freeform' && !intent.concept.trim())
        || (intent.kind === 'npc-archetype' && (typeof intent.archetype !== 'string' || !intent.archetype.trim() || intent.archetype.length > 200))) fail('NPC names, concepts and archetypes must be bounded.');
}

export function buildNpcGenerationPayload(intent, values, main, { database, userRoot, chatId, components, inputRevisions }) {
    validateNpcGenerationIntent(intent);
    const settings = resolvePromptSettings(values);
    const scopeId = String(components['campaign-config'].value.lorebookScopeId || chatId);
    const scope = database.prepare('SELECT state_json, revision FROM scope_state WHERE scope_id = ?').get(scopeId);
    const state = JSON.parse(scope?.state_json || '{}');
    const catalog = database.prepare(`SELECT e.id, e.public_id, e.label, e.revision, e.category, e.search_keywords, b.id AS book_id, b.revision AS book_revision
        FROM entries e JOIN lorebooks b ON b.id = e.lorebook_id JOIN scope_books s ON s.lorebook_id = b.id
        WHERE s.scope_id = ? ORDER BY e.id`).all(scopeId);
    const tracker = components.tracker.value;
    const chat = database.prepare(`SELECT c.metadata_json, o.kind AS owner_kind, o.external_key AS owner_external_key
        FROM chats c JOIN chat_owners o ON o.id = c.owner_id WHERE c.id = ?`).get(chatId);
    const sources = loadPromptSources({ userRoot, database, chat, components });
    inputRevisions.nativeSettings = sources.nativeSettingsRevision;
    inputRevisions.npcScope = { id: scopeId, revision: Number(scope?.revision || 0),
        catalogChecksum: hash(catalog) };
    const forbiddenNames = [...new Set([...catalog.filter(entry => entry.category === 'NPC').map(entry => entry.label),
        tracker.playerCharacter?.name, sources.player?.name, sources.persona?.name].filter(Boolean))];
    const source = intent.source ? readNpcSource(database, userRoot, intent.source) : null;
    if (source) inputRevisions.npcSource = { ...intent.source, payloadChecksum: hash(source) };
    const rawSections = settings.npcCoreSections?.length ? settings.npcCoreSections : DEFAULT_NPC_SECTIONS;
    if (!Array.isArray(rawSections) || rawSections.length > 32 || rawSections.some(section => !section || typeof section.name !== 'string'
        || !section.name.trim() || section.name.length > 80 || /[\n\r:\x00]/.test(section.name)
        || typeof section.description !== 'string' || section.description.length > 8000)) fail('Configured NPC identity sections are malformed.');
    const sections = rawSections.filter(section => !section.hiddenUntilSet);
    const headers = sections.map(section => section.name.trim());
    if (!headers.length || new Set(headers.map(normalize)).size !== headers.length) fail('NPC identity section names must be unique.');
    const history = database.prepare(`SELECT payload_json FROM chat_messages WHERE chat_id = ?
        AND COALESCE(json_extract(payload_json, '$.is_system'), 0) != 1
        AND trim(COALESCE(NULLIF(json_extract(payload_json, '$.mes'), ''), json_extract(payload_json, '$.content'), '')) != ''
        ORDER BY ordinal DESC LIMIT 10`).all(chatId).reverse().map(row => JSON.parse(row.payload_json));
    const activeIds = new Set([...(state.activeRouterKeys || []), ...(state.keywordActivatedKeys || []), ...(state.activeWorldKeys || [])]);
    const active = catalog.filter(entry => activeIds.has(entry.public_id)).slice(0, 15).map(entry => ({ ...entry,
        content: formatEntityBody(readEntryFields(database, entry.id),
            database.prepare('SELECT content FROM entries WHERE id = ?').get(entry.id).content) }));
    const minimal = intent.kind === 'npc-minimal-review';
    const mode = minimal
        ? 'Fix only hard logical impossibilities caused by world/era mismatches. Preserve the entire source writing, personality, motivation, background and existing structure; do not expand or restyle it.'
        : source ? 'Adapt the source to the committed campaign setting while preserving its core personality, motivations and distinguishing traits. Translate incompatible era/genre details.'
            : `Create a distinct NPC grounded in the committed campaign, with credible motives and personal stakes.${intent.archetype ? ` Requested story role: ${intent.archetype}.` : ''}`;
    const naming = NEW_NPC_NAMING_RULE.replace(/\{\{user\}\}/gi, () => sources.player?.name || tracker.playerCharacter?.name || sources.persona?.name || 'the player character');
    const requestedName = source?.name || intent.name.trim();
    const npcInstruction = resolveNpcCategoryInstruction(settings, settings.routerModules?.npc?.instruction);
    const system = `${settings.routerSystemPromptTemplate || ''}\n\n${mode}\n${npcInstruction}\n${naming}
Never create the player character or duplicate an existing scoped NPC. The complete forbidden-name catalog below establishes existence; do not search for existence.
${requestedName ? `Preserve the requested name exactly: ${requestedName}. If it is forbidden, do not silently rename it.` : 'Choose a new suitable name.'}
${minimal ? 'Preserve the source section structure.' : `Use exactly these section headers in this order, each on its own line followed by a colon:\n${sections.map(section => `${section.name.trim()}: ${section.description}`).join('\n')}`}
Keep permanent identity in a single [CORE]...[/CORE] block. No timestamps, scene chronicle, relationship bars or fabricated combat statistics.
${!minimal ? settings.ignoreNpcImportLimits && source ? 'Match the original length approximately.' : `Target approximately ${Number(settings.npcMajorWords) || 225} words.` : ''}
OUTPUT CONTRACT overrides any example/tag format above: return ONLY one JSON object with exactly name (string), content (the complete CORE block string), keywords (array of nonempty strings including the full name). No [[NPC:...]] tags, Markdown fences, commentary or literal template macros.`;
    return { messages: [{ role: 'system', content: system }, { role: 'user', content: [
        source ? `AUTHORITATIVE SOURCE NPC:\n${JSON.stringify(source)}` : `REQUESTED NPC:\n${JSON.stringify({ name: intent.name, concept: intent.concept, archetype: intent.archetype })}`,
        `FORBIDDEN NAMES — COMPLETE SCOPED NPC/PLAYER CATALOG:\n${JSON.stringify(forbiddenNames)}`,
        `COMPLETE SCOPED NPC IDENTITIES (labels and keywords only):\n${JSON.stringify(catalog.filter(entry => entry.category === 'NPC'))}`,
        `COMMITTED TRACKER:\n${String(tracker.currentMemo || '').slice(0, 32_000)}`,
        `RECENT COMMITTED STORY:\n${history.map(message => `${message.name || (message.is_user ? 'Player' : 'Narrator')}: ${message.mes || message.content}`).join('\n\n').slice(-12_000)}`,
        `WORLD REFERENCE:\n${sources.character?.description || ''}`,
        `ACTIVE SCOPED LORE:\n${active.map(entry => `${entry.public_id} | ${entry.label}\n${entry.content}`).join('\n\n').slice(0, 64_000)}`,
    ].join('\n\n') }], tools: [], policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true,
        resultContract: 'npc-v1', minimal, sectionHeaders: headers, forbiddenNames, requestedName, structuredOutput: 'prefer', schemaName: 'npc_entry',
        jsonSchema: { type: 'object', additionalProperties: false, required: ['name', 'content', 'keywords'], properties: {
            name: { type: 'string' }, content: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
        } } } };
}

export function parseGeneratedNpc(content, policy) {
    const invalid = () => { throw new MultihogStateError('The provider did not return a complete NPC with the required identity, sections and keywords.', 'INVALID_NPC_OUTPUT', 422); };
    let npc;
    try {
        if (typeof content !== 'string' || Buffer.byteLength(content) > 256_000) invalid();
        npc = validateNpcDraft(JSON.parse(content));
        if (!/^\[CORE\]\s*\S[\s\S]*\[\/CORE\]$/.test(npc.content)
            || (npc.content.match(/\[\/?CORE\]/g) || []).length !== 2
            || /\[\[NPC:|\{\{[^}]+\}\}|```|<\/?(?:script|iframe|html|body)\b/i.test(JSON.stringify(npc))
            || policy.forbiddenNames.some(name => normalize(name) === normalize(npc.name))
            || (policy.requestedName && npc.name !== policy.requestedName)
            || !npc.keywords.some(key => normalize(key) === normalize(npc.name))) invalid();
        const body = npc.content.slice(6, -7).trim();
        parseGeneratedBiography(body, policy.minimal ? { edited: true } : { sectionHeaders: policy.sectionHeaders });
    } catch { invalid(); }
    return npc;
}
