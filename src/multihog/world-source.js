import { ChatStateError } from '../chat-state/errors.js';
import { MultihogStateError } from './errors.js';
import { requestWorldText } from './world-model-request.js';

function narrativeText(message) {
    let text = message.mes ?? message.content ?? '';
    if (Array.isArray(text)) text = text.filter(part => part?.type === 'text').map(part => part.text || '').join('\n');
    return String(text)
        .replace(/<details[^>]*>[\s\S]*?<\/details>/gi, '')
        .replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, '')
        .replace(/###\s*STATE MEMO[^]*?(?=\n\[RNG_QUEUE|\n###|\n\[(?!RNG_QUEUE)[A-Z]|$)/i, '')
        .replace(/\[RNG_QUEUE(?:_d100)?\s[^\]]*\][\s\S]*?(?:\[\/RNG_QUEUE(?:_d100)?\]|$)/gi, '')
        .replace(/\[[A-Z_]+\][\s\S]*?(?:\[\/[A-Z_]+\]|$)/g, '')
        .replace(/###\s*CURRENT USER INPUT[^\n]*\n?/gi, '')
        .replace(/\[Continue the narrative\]/gi, '').trim();
}

/** Freeze committed narrative and destination revision inside the queue transaction. */
export function composeWorldSourcePlan(database, chatId, intent) {
    const rows = intent.lookback ? database.prepare(`SELECT message_id, payload_json FROM chat_messages
        WHERE chat_id = ? AND coalesce(json_extract(payload_json, '$.is_system'), 0) = 0
        ORDER BY ordinal DESC LIMIT ?`).all(chatId, intent.lookback).reverse() : [];
    const messages = rows.flatMap(row => {
        const message = JSON.parse(row.payload_json), text = narrativeText(message);
        return text ? [{ id: row.message_id, name: String(message.name || (message.is_user ? 'User' : 'Assistant')), text }] : [];
    });
    if (!messages.length) throw new ChatStateError('No readable committed narrative exists in the selected lookback.',
        'WORLD_SOURCE_NARRATIVE_REQUIRED', 409);
    if (Buffer.byteLength(JSON.stringify(messages), 'utf8') > 8 * 1024 * 1024 - 16 * 1024) {
        throw new ChatStateError('Skeleton Source narrative exceeds the request limit. Reduce lookback.', 'WORLD_SOURCE_CONTEXT_TOO_LARGE', 413);
    }
    const mapRevision = Number(database.prepare(`SELECT revision FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'map'`).get(chatId)?.revision || 0);
    return { ...intent, messages, mapRevision };
}

/** Only the owning map field is written, together with the durable acknowledgement. */
export async function executeWorldSource({ repository, job, run, provider, profile, secrets }) {
    const plan = run.promptSnapshot.manualWorld;
    const map = repository.getComponent('campaign', run.chatId, 'map');
    if (map.revision !== plan.mapRevision) throw new MultihogStateError(
        'World settings changed after the source was queued.', 'REVISION_CONFLICT', 409);
    const system = `You are a World Architect. Analyze the provided chat history segment and extract a concise, generalized Skeleton Source for world generation.

## Skeleton Source Definition
A single paragraph describing the world's broad social texture, environment, hierarchy, technology or magic level, recurring tensions, and thematic tone.
- Generalize from the setting rather than copying story entities verbatim.
- Do NOT name or identify player characters, party members, NPCs, factions, institutions, locations, quests, or conflicts from the chat.
- Do NOT list or summarize specific plot events.
- Never turn a party member or current story participant into Skeleton Source material.
- Do not invent facts unsupported by the chat.

Output ONLY the single-paragraph Skeleton Source. No preamble or meta-commentary.`;
    let summary = await requestWorldText({ provider, job, run, profile, secrets, purpose: 'world-skeleton-source',
        errorPrefix: 'WORLD_SOURCE', messages: [{ role: 'system', content: system },
            { role: 'user', content: `## RECENT CHAT HISTORY\n${plan.messages.map(message => `${message.name}: ${message.text}`).join('\n\n')}\n\nGenerate the Skeleton Source:` }] });
    if ((summary.startsWith('"') && summary.endsWith('"')) || (summary.startsWith("'") && summary.endsWith("'"))) {
        summary = summary.slice(1, -1).trim();
    }
    if (!summary || Buffer.byteLength(summary, 'utf8') > 64 * 1024) throw new MultihogStateError(
        'Skeleton Source must contain a bounded nonempty summary.', 'WORLD_SOURCE_INVALID_SUMMARY', 502);
    return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
        componentWrites: [{ component: 'map', expectedRevision: map.revision, operations: [
            { type: 'set', path: 'worldProgressionSkeletonAtmosphereSummary', value: summary },
        ] }], output: { ok: true, mode: 'source', summary } });
}
