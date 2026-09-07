import fs from 'node:fs';
import path from 'node:path';

import { read as readCharacterCard } from '../character-card-parser.js';

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function text(value) {
    return String(value || '').trim();
}

function promptById(prompts, identifier) {
    return (Array.isArray(prompts) ? prompts : []).find(item => item?.identifier === identifier) || null;
}

function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function metadataFromChat(chat) {
    if (chat?.metadata && typeof chat.metadata === 'object') return asObject(chat.metadata);
    if (typeof chat?.metadata_json === 'string') {
        try { return asObject(JSON.parse(chat.metadata_json)); } catch { return {}; }
    }
    return {};
}

function loadPromptManager(userRoot) {
    const settings = readJson(path.join(userRoot, 'settings.json')) || {};
    const openai = asObject(settings.oai_settings);
    const prompts = openai.prompts || settings.prompts || [];
    return {
        main: text(promptById(prompts, 'main')?.content || openai.main_prompt),
        jailbreak: text(promptById(prompts, 'jailbreak')?.content || openai.jailbreak_prompt),
        nsfw: text(promptById(prompts, 'nsfw')?.content),
    };
}

function loadPersona(userRoot, chatMetadata) {
    const settings = readJson(path.join(userRoot, 'settings.json')) || {};
    const power = asObject(settings.power_user);
    const metadata = asObject(chatMetadata);
    const avatar = text(metadata.persona || power.default_persona || settings.user_avatar);
    const named = asObject(power.personas)[avatar];
    return {
        name: text(metadata.persona_name || power.persona_name || named?.name),
        avatar,
        description: text(named?.description || named || power.persona_description),
    };
}

function characterFileCandidates(userRoot, ownerKey) {
    const key = text(ownerKey);
    if (!key) return [];
    const characters = path.join(userRoot, 'characters');
    const names = [key, key.endsWith('.png') ? key : `${key}.png`];
    return [...new Set(names)].map(name => path.join(characters, name));
}

function loadCharacter(userRoot, ownerKind, ownerKey) {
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

/** Character, persona, and Prompt Manager text. Never copies secret values. */
export function loadPromptSources({ userRoot, chat }) {
    const row = asObject(chat);
    const metadata = metadataFromChat(row);
    return {
        promptManager: loadPromptManager(userRoot),
        persona: loadPersona(userRoot, metadata),
        character: loadCharacter(userRoot, row.owner?.kind || row.owner_kind, row.owner?.externalKey || row.owner_external_key),
    };
}
