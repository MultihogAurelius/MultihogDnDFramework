import fs from 'node:fs';
import path from 'node:path';

import { MultihogStateError } from './errors.js';
import { read as readCharacterCard } from '../character-card-parser.js';
import { buildManagedMainPrompt, resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { mergeSnapshotSettings } from '../../public/scripts/multihog/prompt-snapshot.js';
import { resolveCampaignPlayer } from '../../public/scripts/extensions/multihog/src/state/player-identity.js';

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

function promptById(prompts, identifier) {
    return (Array.isArray(prompts) ? prompts : []).find(item => item?.identifier === identifier) || null;
}

function metadataFromChat(chat) {
    if (chat?.metadata && typeof chat.metadata === 'object') return asObject(chat.metadata);
    if (typeof chat?.metadata_json === 'string') {
        try { return asObject(JSON.parse(chat.metadata_json)); } catch { return {}; }
    }
    return {};
}

function loadPromptManager(settings) {
    const openai = asObject(settings.oai_settings);
    const prompts = openai.prompts || settings.prompts || [];
    return {
        main: text(promptById(prompts, 'main')?.content || openai.main_prompt),
        jailbreak: text(promptById(prompts, 'jailbreak')?.content || openai.jailbreak_prompt),
        nsfw: text(promptById(prompts, 'nsfw')?.content),
    };
}

function loadPersona(settings, chatMetadata) {
    const power = asObject(settings.power_user);
    const metadata = asObject(chatMetadata);
    const avatar = text(metadata.persona || power.default_persona || settings.user_avatar);
    const named = asObject(power.personas)[avatar];
    const description = asObject(power.persona_descriptions)[avatar];
    return {
        name: text(metadata.persona_name || (typeof named === 'string' ? named : named?.name)
            || power.persona_name || settings.name1),
        avatar,
        description: text(description?.description ?? named?.description ?? power.persona_description),
    };
}

function characterFileCandidates(userRoot, ownerKey) {
    const key = text(ownerKey);
    if (!key) return [];
    const characters = path.join(userRoot, 'characters');
    const names = [key, key.endsWith('.png') ? key : `${key}.png`];
    return [...new Set(names)].map(name => path.join(characters, name));
}

export function loadCharacter(userRoot, ownerKind, ownerKey) {
    if (String(ownerKind || '') !== 'character') return null;
    for (const filePath of characterFileCandidates(userRoot, ownerKey)) {
        if (!fs.existsSync(filePath)) continue;
        try {
            const card = JSON.parse(readCharacterCard(fs.readFileSync(filePath)));
            const data = asObject(card.data || card);
            return {
                name: text(data.name || card.name),
                description: text(data.description || card.description),
                personality: text(data.personality || card.personality),
                scenario: text(data.scenario || card.scenario),
                systemPrompt: text(data.system_prompt),
                postHistory: text(data.post_history_instructions),
            };
        } catch {
            continue;
        }
    }
    return null;
}

export function resolveNarratorName({ profile, promptSnapshot }) {
    const config = asObject(profile?.config);
    return String(promptSnapshot?.narratorName || promptSnapshot?.groupSpeaker?.character?.name
        || promptSnapshot?.groupVariantName || promptSnapshot?.character?.name
        || config.characterName || config.name || 'Narrator');
}

export function captureGroupSpeaker(userRoot, chat, avatar) {
    const safeName = value => typeof value === 'string' && value.length > 0 && value.length <= 255
        && !/[\\/:]/.test(value) && value !== '.' && value !== '..';
    let group;
    if (chat.owner_kind === 'group' && safeName(chat.owner_key) && safeName(avatar) && avatar.endsWith('.png')) {
        try {
            group = JSON.parse(fs.readFileSync(path.join(userRoot, 'groups', chat.owner_key + '.json'), 'utf8'));
        } catch {
            // A missing or unreadable group cannot authorize a speaker.
        }
    }
    const character = Array.isArray(group?.members) && group.members.includes(avatar)
        ? loadCharacter(userRoot, 'character', avatar) : null;
    if (!character?.name) throw new MultihogStateError('The requested group speaker is unavailable.', 'INVALID_GROUP_SPEAKER', 409);
    return { avatar, character };
}

/** Character, player identity, and Prompt Manager text. Never copies secret values. */
export function loadPromptSources({ userRoot, chat, database, components = {} }) {
    if (!database) throw new Error('Prompt sources require the authoritative user database.');
    const document = database.prepare(`SELECT revision, payload FROM documents
        WHERE document_type = 'native-settings' AND document_key = 'current'`).get();
    const settings = document ? JSON.parse(document.payload) : {};
    const values = mergeSnapshotSettings({ components });
    const file = resolvePromptSettings(values).diceFunctionTool ? 'sysprompt.txt' : 'sysprompt_legacy.txt';
    const raw = fs.readFileSync(new URL(`../../public/scripts/extensions/multihog/${file}`, import.meta.url), 'utf8');
    const row = asObject(chat);
    const metadata = metadataFromChat(row);
    const player = resolveCampaignPlayer(values);
    const promptManager = loadPromptManager(settings);
    if (!values.customSysprompt) delete promptManager.main;
    return {
        promptManager,
        managedMain: values.customSysprompt ? null : buildManagedMainPrompt(raw, values),
        nativeSettingsRevision: Number(document?.revision || 0),
        ...(values.enabled !== false && (player.name || player.bio)
            ? { player }
            : { persona: loadPersona(settings, metadata) }),
        character: loadCharacter(userRoot, row.owner?.kind || row.owner_kind, row.owner?.externalKey || row.owner_external_key),
    };
}
