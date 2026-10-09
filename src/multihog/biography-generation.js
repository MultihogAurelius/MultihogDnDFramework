import { MultihogStateError } from './errors.js';
import { DEFAULT_PC_SECTIONS } from '../../public/scripts/extensions/multihog/src/state/schema-sections.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { snapshotBiographyCharacter } from './map-architect-character-references.js';
import { loadPromptSources } from './prompt-sources.js';

const invalid = message => { throw new MultihogStateError(message, 'INVALID_BIOGRAPHY_INTENT', 400); };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateBiographyIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)
        || !['persona-biography', 'pc-import-minimal', 'pc-import-full', 'player-card-edit'].includes(intent.kind)) invalid('An explicit biography intent is required.');
    if (intent.kind === 'player-card-edit') {
        if (Object.keys(intent).some(key => !['kind', 'instructions'].includes(key)) || typeof intent.instructions !== 'string'
            || !intent.instructions.trim() || intent.instructions.length > 32_000) invalid('Player Card edits require a bounded change instruction.');
        return;
    }
    const persona = intent.kind === 'persona-biography';
    const allowed = persona ? ['kind', 'name', 'wordCount', 'hints', 'preferCharacterBlock', 'lookback'] : ['kind', 'ownerId', 'cardChecksum', 'wordCount'];
    if (Object.keys(intent).some(key => !allowed.includes(key))
        || (!(intent.wordCount === 'same' && !persona) && (!Number.isSafeInteger(intent.wordCount) || intent.wordCount < 50 || intent.wordCount > 5000))) invalid('Biography options must be bounded typed fields.');
    if (persona) {
        if (typeof intent.name !== 'string' || !intent.name.trim() || intent.name.length > 512 || /[\x00-\x1f]/.test(intent.name)
            || (intent.hints !== undefined && (typeof intent.hints !== 'string' || intent.hints.length > 32_000))
            || (intent.preferCharacterBlock !== undefined && typeof intent.preferCharacterBlock !== 'boolean')
            || (intent.lookback !== undefined && (!Number.isSafeInteger(intent.lookback) || intent.lookback < 1 || intent.lookback > 1000))) invalid('Persona name, hints and story window must be bounded.');
    } else if (!uuid.test(intent.ownerId || '') || !/^[0-9a-f]{64}$/.test(intent.cardChecksum || '')) invalid('An immutable native-card owner and inspected checksum are required.');
}

function sectionsFor(settings) {
    const sections = Array.isArray(settings.pcCoreSections) && settings.pcCoreSections.length ? settings.pcCoreSections : DEFAULT_PC_SECTIONS;
    if (sections.length > 32 || sections.some(section => !section || typeof section.name !== 'string' || !section.name.trim()
        || section.name.length > 80 || /[\n\r:\x00]/.test(section.name) || typeof section.description !== 'string' || section.description.length > 8000)
        || new Set(sections.map(section => section.name.trim().toLowerCase())).size !== sections.length) invalid('Configured PC sections are malformed or exceed their limits.');
    return sections;
}

export function buildBiographyPayload(intent, values, main, context) {
    validateBiographyIntent(intent);
    const settings = resolvePromptSettings(values);
    const { database, userRoot, chatId, components, inputRevisions } = context;
    const tracker = components.tracker;
    if (intent.kind === 'player-card-edit') {
        const card = tracker.value.playerCharacter;
        if (!card || typeof card.bio !== 'string' || !card.bio.trim() || card.bio.length > 64_000) invalid('The committed Player Card is missing or exceeds the editing limit.');
        return { messages: [
            { role: 'system', content: 'You are a persona editor for a roleplay system. Apply only the requested changes to the existing Player Card. Preserve all other details, names, structure and prose. Output the entire revised card, without preamble, commentary, Markdown fences or template macros.' },
            { role: 'user', content: `CURRENT PERSONA:\n${card.bio}\n\nREQUESTED CHANGES:\n${intent.instructions}\n\nOutput the full revised persona now.` },
        ], tools: [], policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true, resultContract: 'biography-v1', edited: true } };
    }
    const sections = sectionsFor(settings);
    const headers = sections.map(section => section.name.trim());
    const template = sections.map(section => `${section.name.trim()}:\n${section.description}`).join('\n\n');
    const persona = intent.kind === 'persona-biography';
    let card, user, system;
    if (persona) {
        const memo = String(tracker.value.currentMemo || '');
        let cleanMemo = memo.replace(/<\/?memo>/gi, '').replace(/<[^>]+>/g, ' ').trim();
        if (intent.preferCharacterBlock) {
            const block = memo.match(/\[CHARACTER\]([\s\S]*?)\[\/CHARACTER\]/i);
            if (block) cleanMemo = `[CHARACTER]\n${block[1].trim()}\n[/CHARACTER]\n\n${cleanMemo}`;
        }
        const limit = intent.lookback ?? Math.max(1, Math.min(1000, Number(settings.directPromptContext) || 15));
        const messages = database.prepare('SELECT payload_json FROM chat_messages WHERE chat_id = ? ORDER BY ordinal').all(chatId)
            .map(row => JSON.parse(row.payload_json)).filter(message => !message.is_system && String(message.mes || message.content || '').trim()).slice(-limit);
        const story = messages.map(message => `${message.is_user ? 'Player' : message.name || 'Narrator'}: ${message.mes || message.content}`).join('\n\n');
        user = `CHARACTER CARD:\n${cleanMemo}\n\n## RECENT STORY (Last ${messages.length} messages)\n${story}\n\nPLAYER PREFERENCES:\n${intent.hints || '(none)'}\n\nWrite the persona description for ${intent.name}. Target approximately ${intent.wordCount} words.`;
        system = `You are a persona writer for a roleplay system. Write a third-person description for ${intent.name} based on the committed character card, player preferences and story. Faithfully include all supplied traits, background, species, gender and appearance. Recent story is for voice, relationships and situation, never stats contradicting the card.`;
    } else {
        card = snapshotBiographyCharacter(database, { root: userRoot }, intent.ownerId, intent.cardChecksum);
        inputRevisions.nativeCharacter = { id: intent.ownerId, checksum: card.checksum };
        const chat = database.prepare(`SELECT c.metadata_json, o.kind AS owner_kind, o.external_key AS owner_external_key
            FROM chats c JOIN chat_owners o ON o.id = c.owner_id WHERE c.id = ?`).get(chatId);
        const sources = loadPromptSources({ userRoot, database, chat, components });
        inputRevisions.nativeSettings = sources.nativeSettingsRevision;
        const replace = text => text.replace(/\{\{char\}\}/gi, card.name);
        const text = [`Name: ${card.name}`, card.description.trim() ? `Description:\n${replace(card.description.trim())}` : '',
            card.personality.trim() ? `Personality:\n${replace(card.personality.trim())}` : ''].filter(Boolean).join('\n\n');
        user = `CHARACTER CARD:\n${text}\n\nWORLD REFERENCE (conflict checking/context only, never copy):\n${sources.character?.description || '(none)'}`;
        if (intent.kind === 'pc-import-minimal') {
            system = `You are a persona transcription assistant, not a creative writer. Copy the character card almost verbatim. Preserve its structure, voice, order and details. Only repair hard era/world impossibilities (e.g. smartphone in a medieval world) and replace literal {{char}} with ${card.name}. Do not invent or expand anything or copy the world reference. Output must start with exactly Personality: on its own line, then the transcribed card. No preamble or closing remarks.`;
        } else {
            system = `You are a persona writer. Write a third-person biography for ${card.name}, making the character native to the campaign setting. Actively adapt appearance, background and mannerisms without dropping supplied traits, species, gender or appearance. World reference provides setting context only and must never be copied. ${intent.wordCount === 'same' ? 'Match the original card length approximately.' : `Target approximately ${intent.wordCount} words.`}`;
        }
    }
    if (intent.kind !== 'pc-import-minimal') system += `\n\nUse ONLY these exact section headers in this order, each on its own line followed by a colon:\n${template}\n\nDo not copy other characters' section formats, add sections or merge them. Write in third person, grounded natural prose, without purple prose, excessive em-dashes, cliches, preamble, title or closing statement. Clothing/armor/gear belong only in Equipment (if present), never Body. Never output literal {{char}}, {{user}} or other {{...}} macros; use actual proper names. ${persona ? `Target approximately ${intent.wordCount} words across all sections.` : ''}`;
    return { messages: [{ role: 'system', content: system }, { role: 'user', content: user }], tools: [],
        policy: { macroExpansion: 'literal', outputCleanup: 'none', providerStreaming: true,
            resultContract: 'biography-v1', minimal: intent.kind === 'pc-import-minimal', sectionHeaders: headers } };
}

export function parseGeneratedBiography(content, policy) {
    const fail = () => { throw new MultihogStateError('The provider did not return a complete bounded biography with the required sections.', 'INVALID_BIOGRAPHY_OUTPUT', 422); };
    if (typeof content !== 'string' || !content.trim() || content.length > 64_000 || Buffer.byteLength(content) > 256_000
        || /```|<\/?(?:script|iframe|html|body)\b|[\x00-\x08\x0b\x0c\x0e-\x1f]/i.test(content)) fail();
    const bio = content.trim();
    if (policy.minimal) {
        if (!/^Personality:\s*\n\S/.test(bio) || /\{\{char\}\}/i.test(bio)) fail();
    } else if (policy.edited) {
        if (/\{\{[^}]+\}\}/.test(bio)) fail();
    } else {
        if (/\{\{[^}]+\}\}/.test(bio) || !Array.isArray(policy.sectionHeaders) || !policy.sectionHeaders.length) fail();
        const labels = [...bio.matchAll(/^([^\n:\r]{1,80}):[ \t]*/gm)].map(match => match[1]);
        if (JSON.stringify(labels) !== JSON.stringify(policy.sectionHeaders) || !bio.startsWith(`${labels[0]}:`)) fail();
        for (let index = 0; index < labels.length; index++) {
            const start = bio.indexOf(`${labels[index]}:`) + labels[index].length + 1;
            const end = index + 1 < labels.length ? bio.indexOf(`${labels[index + 1]}:`, start) : bio.length;
            if (!bio.slice(start, end).trim()) fail();
        }
    }
    return bio;
}
