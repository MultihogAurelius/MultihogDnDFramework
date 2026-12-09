import { MultihogStateError } from './errors.js';
import { readVisualSubject } from './visual-subjects.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { loadPromptSources } from './prompt-sources.js';
import { buildPortraitStoryContext, portraitStoryLookbackCount } from '../../public/scripts/extensions/multihog/src/state/portrait-story-lookback.js';
import { stripCyoaChoiceBlocks, narrativeMentionsNpcName } from '../../public/scripts/extensions/multihog/src/state/present-now.js';
import { buildLocationPath, leafLocationName } from '../lorebooks/location-tree.js';
import { formatEntityBody, readEntryFields } from '../lorebooks/entity-fields.js';

const invalid = message => { throw new MultihogStateError(message, 'INVALID_PORTRAIT_INTENT', 400); };
export function validatePortraitIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent) || intent.kind !== 'visual-prompt'
        || !['character', 'npc', 'location'].includes(intent.mode) || Object.keys(intent).some(key => !['kind', 'mode', 'subjectId', 'subjectChecksum'].includes(key))
        || typeof intent.subjectId !== 'string' || typeof intent.subjectChecksum !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(intent.subjectId || '')
        || !/^[0-9a-f]{64}$/.test(intent.subjectChecksum || '')) invalid('An immutable inspected visual subject is required.');
}

export function buildPortraitPayload(intent, values, main, { database, userRoot, chatId, components, inputRevisions }) {
    validatePortraitIntent(intent);
    const subject = readVisualSubject(database, chatId, intent.subjectId);
    if (subject.checksum !== intent.subjectChecksum) throw new MultihogStateError('The original visual source changed.', 'IMAGE_SUBJECT_CONFLICT', 409);
    if ((intent.mode === 'location') !== (subject.category === 'LOC') || (intent.mode === 'npc' && subject.category !== 'NPC')) invalid('The prompt mode does not match the committed subject.');
    const settings = resolvePromptSettings(values);
    const chat = database.prepare(`SELECT c.metadata_json, o.kind AS owner_kind, o.external_key AS owner_external_key
        FROM chats c JOIN chat_owners o ON o.id = c.owner_id WHERE c.id = ?`).get(chatId);
    const sources = loadPromptSources({ userRoot, database, chat, components });
    inputRevisions.nativeSettings = sources.nativeSettingsRevision;
    inputRevisions.visualSubject = { id: subject.id, checksum: subject.checksum, ...(subject.entryId ? { entryId: subject.entryId, revision: subject.entryRevision } : {}) };
    const scope = database.prepare('SELECT revision, state_json FROM scope_state WHERE scope_id = ?').get(subject.scopeId);
    inputRevisions.loreScope = { id: subject.scopeId, revision: Number(scope?.revision || 0) };
    const state = JSON.parse(scope?.state_json || '{}');
    const active = new Set([...(state.activeRouterKeys || []), ...(state.keywordActivatedKeys || []), ...(state.activeWorldKeys || [])]);
    const catalog = database.prepare(`SELECT e.public_id, e.label, e.category, e.revision FROM entries e
        JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ?
        AND COALESCE(json_type(e.extra_json, '$.extensions.rpgSkeleton'), '') <> 'true' ORDER BY e.id`).all(subject.scopeId);
    const inspectedEntries = new Map();
    const readBody = entry => {
        inspectedEntries.set(entry.public_id, { id: entry.public_id, revision: Number(entry.revision) });
        const row = database.prepare('SELECT id, content FROM entries WHERE public_id = ?').get(entry.public_id);
        return row ? formatEntityBody(readEntryFields(database, row.id), row.content) : '';
    };
    const history = database.prepare(`SELECT payload_json FROM chat_messages WHERE chat_id = ?
        AND COALESCE(json_extract(payload_json, '$.is_system'), 0) != 1
        AND trim(COALESCE(NULLIF(json_extract(payload_json, '$.mes'), ''), json_extract(payload_json, '$.content'), '')) != ''
        ORDER BY ordinal DESC LIMIT 100`).all(chatId).reverse().map(row => JSON.parse(row.payload_json));
    const body = message => String(message.mes || message.content || '');
    const narrator = database.prepare(`SELECT payload_json FROM chat_messages WHERE chat_id = ?
        AND COALESCE(json_extract(payload_json, '$.is_system'), 0) != 1
        AND COALESCE(json_extract(payload_json, '$.is_user'), 0) != 1
        AND (? = 1 OR COALESCE(json_extract(payload_json, '$.is_hidden'), 0) != 1)
        AND COALESCE(json_extract(payload_json, '$.extra.summary'), 0) = 0
        AND COALESCE(json_extract(payload_json, '$.extra.is_summary'), 0) = 0
        AND json_extract(payload_json, '$.extra.summary_data') IS NULL
        AND trim(COALESCE(NULLIF(json_extract(payload_json, '$.mes'), ''), json_extract(payload_json, '$.content'), '')) != ''
        ORDER BY ordinal DESC LIMIT 2`).all(chatId, settings.routerIncludeHidden ? 1 : 0).reverse().map(row => JSON.parse(row.payload_json));
    const subjectEntryRow = subject.entryId
        ? database.prepare('SELECT id, category, label, parent_id FROM entries WHERE public_id = ?').get(subject.entryId)
        : null;
    const subjectDisplayPath = subjectEntryRow && subject.category === 'LOC'
        ? buildLocationPath(database, subjectEntryRow)
        : subject.label;
    const parts = [`${intent.mode === 'location' ? 'Location Path' : 'Character Name'}: ${subjectDisplayPath}`,
        `AUTHORITATIVE SUBJECT ${subject.entryId || subject.id}:\n${subject.content.slice(0, 32_000)}`];
    const tracker = components.tracker.value;
    if (intent.mode === 'location') {
        const pushParentChain = (entry, label) => {
            const parentSubject = entry ? database.prepare(`SELECT id FROM multihog_visual_subjects
                WHERE chat_id = ? AND source_kind = 'lore' AND source_key = ?`).get(chatId, entry.public_id) : null;
            const art = parentSubject && components.visual.value.visualReferences?.[parentSubject.id];
            if (entry || art) parts.push(`Parent Location Chain — style/theme guide only, not the target: ${label}\n${entry ? readBody(entry).slice(0, 900) : ''}${art ? '\nReference scene art exists: match its palette, materials and atmosphere, but depict a distinct place.' : ''}`);
        };
        if (subjectEntryRow?.parent_id != null) {
            let parentId = Number(subjectEntryRow.parent_id);
            const seen = new Set([Number(subjectEntryRow.id)]);
            while (parentId != null && !seen.has(parentId)) {
                seen.add(parentId);
                const parentRow = database.prepare('SELECT id, public_id, category, label, parent_id, revision FROM entries WHERE id = ?').get(parentId);
                if (!parentRow) break;
                const matches = catalog.filter(row => row.public_id === parentRow.public_id);
                pushParentChain(matches[0] || parentRow, buildLocationPath(database, parentRow));
                parentId = parentRow.parent_id == null ? null : Number(parentRow.parent_id);
            }
        } else {
            const ancestors = subjectDisplayPath.split('::').map(part => part.trim());
            ancestors.pop();
            while (ancestors.length) {
                const label = ancestors.join(' :: ');
                const matches = catalog.filter(row => row.category === 'LOC' && row.label.split('::').map(part => part.trim()).join(' :: ') === label);
                if (matches.length > 1) throw new MultihogStateError('A parent location breadcrumb has multiple scoped identities.', 'AMBIGUOUS_LOCATION', 409);
                pushParentChain(matches[0], label);
                ancestors.pop();
            }
        }
        parts.push(`Recent Narrator Output (last 2 replies):\n${narrator.slice(-2).map(message => `${message.name || 'Narrator'}:\n${body(message)}`).join('\n\n').slice(0, 6000)}`);
        if (tracker.playerCharacter?.name) parts.push(`Player Character: ${tracker.playerCharacter.name}\n${String(tracker.playerCharacter.bio || '').slice(0, 16_000)}`);
        if (settings.portraitLocationIncludePresentNpcs) {
            const text = stripCyoaChoiceBlocks(body(narrator.at(-1) || {}));
            const recentlyRecorded = new Set((state.routerLog?.[0]?.record || []).filter(item => !/\(updated\)/i.test(String(item)))
                .map(item => String(item).replace(/\s*\(.*\)\s*$/g, '').trim()).filter(id => id.startsWith('NPC:')));
            for (const entry of catalog.filter(row => row.category === 'NPC')) {
                if (!narrativeMentionsNpcName(text, entry.label, { requireFullName: recentlyRecorded.has(entry.public_id) })) continue;
                parts.push(`Characters Present Now: ${entry.label} [${entry.public_id}]\n${readBody(entry).slice(0, 8000)}`);
            }
        }
    } else if (settings.portraitUseStoryLookback) {
        const recent = buildPortraitStoryContext({ chat: history.map(message => ({ ...message, mes: body(message) })) }, portraitStoryLookbackCount(settings),
            { maxChars: intent.mode === 'npc' ? 4000 : 12_000, label: 'Recent Scene Context' });
        if (recent) parts.push(recent);
        if (intent.mode === 'character') {
            parts.push(`Current Game State:\n${String(tracker.currentMemo || '').slice(0, 2000)}`);
            for (const entry of catalog.filter(row => active.has(row.public_id))) parts.push(`Active Lore: ${entry.label}\n${readBody(entry).slice(0, 600)}`);
        }
    }
    if (intent.mode === 'character' || intent.mode === 'location' || settings.portraitUseStoryLookback) {
        if (sources.character?.description) parts.push(`Narrator Card Description (world context):\n${sources.character.description.slice(0, 2000)}`);
    }
    if (intent.mode === 'location' || settings.portraitUseStoryLookback) {
        if (sources.persona?.description) parts.push(`User Persona (art context):\n${sources.persona.description.slice(0, 8000)}`);
        if (intent.mode !== 'location' && sources.player?.bio) {
            parts.push(`Player Character: ${sources.player.name}\n${sources.player.bio.slice(0, 8000)}`);
        }
    }
    const field = intent.mode === 'location' ? 'portraitLocationSystemPrompt' : intent.mode === 'npc' ? 'portraitNpcSystemPrompt' : 'portraitCharacterSystemPrompt';
    const name = intent.mode === 'location' ? leafLocationName(subjectEntryRow?.label || subject.label) : subject.label;
    const system = String(settings[field] || '').replace(/\{\{name\}\}/g, () => name).replace(/\{\{path\}\}/g, () => subjectDisplayPath)
        .replace(/\{\{wordtarget\}\}/g, () => String(settings.portraitPromptWordTarget || 200));
    inputRevisions.visualLoreEntries = [...inspectedEntries.values()];
    return { messages: [{ role: 'system', content: system }, { role: 'user', content: parts.join('\n\n---\n\n') }], tools: [],
        policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true, resultContract: 'visual-prompt-v1' } };
}

export function parseGeneratedPortraitPrompt(content) {
    if (typeof content !== 'string' || !content.trim() || content.length > 16_000 || Buffer.byteLength(content) > 64_000
        || /```|\{\{[^}]+\}\}|<\/?(?:script|iframe|html|body)\b|[\x00-\x08\x0b\x0c\x0e-\x1f]/i.test(content)) {
        throw new MultihogStateError('The provider did not return a complete bounded image prompt.', 'INVALID_PORTRAIT_OUTPUT', 422);
    }
    return content.trim();
}
