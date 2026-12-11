export const LEGACY_PROMPTS = [
    { identifier: 'personaDescription', name: 'Persona Description', marker: true },
    { identifier: 'charDescription', name: 'Char Description', marker: true },
    { identifier: 'charPersonality', name: 'Char Personality', marker: true },
    { identifier: 'scenario', name: 'Scenario', marker: true },
    {
        identifier: 'enhanceDefinitions',
        name: 'Enhance Definitions',
        marker: false,
        content: "If you have more knowledge of {{char}}, add to the character's lore and personality to enhance them but keep the Character Sheet's definitions absolute.",
    },
    { identifier: 'dialogueExamples', name: 'Chat Examples', marker: true },
].map(prompt => ({ role: 'system', system_prompt: true, ...prompt }));

export const LEGACY_PROMPT_IDS = new Set(LEGACY_PROMPTS.map(prompt => prompt.identifier));
export const CHAT_COMPLETION_ORDER_ID = 100001;

export function getSillyTavernPromptOrder(orders) {
    if (!Array.isArray(orders)) return [];
    for (const id of [CHAT_COMPLETION_ORDER_ID, 100000]) {
        const order = orders.find(item => String(item?.character_id) === String(id))?.order;
        if (Array.isArray(order) && order.length) return order.filter(Boolean);
    }
    return [];
}

export const LEGACY_PROMPT_PRESET_DEFAULTS = {
    scenario_format: '{{scenario}}',
    personality_format: '{{personality}}',
    new_example_chat_prompt: '[Example Chat]',
};

/** Show missing slots as disabled while keeping the saved preset order intact. */
export function withLegacyPromptSlots(order) {
    const display = [...order];
    for (const { identifier } of LEGACY_PROMPTS) {
        if (order.some(entry => entry.identifier === identifier)) continue;
        const anchor = identifier === 'dialogueExamples' ? 'chatHistory' : 'nsfw';
        const index = display.findIndex(entry => entry.identifier === anchor);
        display.splice(index < 0 ? display.length : index, 0, { identifier, enabled: false });
    }
    return display;
}

export function formatLegacyField(value, format, macro) {
    return value && format ? format.replaceAll(macro, () => value) : value;
}

export function legacyPromptText(content) {
    return typeof content === 'string' && content.trim() ? content : undefined;
}

function parseExampleBlock(block, user, character) {
    const messages = [];
    for (const line of block.trim().split(/\r?\n/)) {
        const speaker = [user, character].find(name => line.startsWith(`${name}:`));
        if (speaker) {
            messages.push({
                name: speaker === user ? 'example_user' : 'example_assistant',
                content: line.slice(speaker.length + 1).trimStart(),
            });
        } else if (messages.length) {
            messages.at(-1).content += `\n${line}`;
        } else if (line.trim()) {
            messages.push({ content: line });
        }
    }
    return messages;
}

export function legacyPromptContributions(snapshot, expand) {
    const manager = snapshot.promptManager;
    if (!manager?.legacyPrompts?.length) return [];
    const { legacyPrompts, promptOrder: order, legacyFormats: formats } = manager;
    const character = snapshot.character || {};
    const metadata = snapshot.chat?.metadata;
    const scenario = metadata?.scenario || character.scenario;
    const examples = metadata?.mes_example || character.messageExamples;
    const personaPosition = snapshot.persona?.position ?? 0;
    const persona = snapshot.player?.bio ?? ([0, 1].includes(personaPosition) ? snapshot.persona?.description : '');
    const fields = {
        personaDescription: persona,
        charDescription: typeof metadata?.multihogScenario?.context === 'string' ? '' : character.description,
        charPersonality: character.personality,
        scenario,
        dialogueExamples: examples,
    };
    const macros = { persona, description: character.description, personality: character.personality, scenario, mesExamplesRaw: examples };
    const expandLegacy = value => expand(String(value ?? '').replace(/{{(persona|description|personality|scenario|mesExamplesRaw)}}/g,
        (_, field) => macros[field] ?? ''));
    const generationType = snapshot.mode === 'swipe' ? 'swipe' : snapshot.mode === 'continue' ? 'continue' : 'normal';
    const main = order.indexOf('main');
    const history = order.indexOf('chatHistory');
    const jailbreak = order.indexOf('jailbreak');
    return legacyPrompts.flatMap(prompt => {
        if (!prompt.enabled || (prompt.triggers.length && !prompt.triggers.includes(generationType))) return [];
        const kind = prompt.identifier;
        const index = order.indexOf(kind);
        const position = index < main ? 'beforeMain'
            : history < 0 || index < history ? 'beforeHistory'
                : jailbreak < 0 || index < jailbreak ? 'afterHistory' : 'afterJailbreak';
        const value = legacyPromptText(prompt.content) ?? fields[kind];
        if (kind === 'dialogueExamples') {
            const separator = expandLegacy(formats.new_example_chat_prompt);
            return expandLegacy(value).split(/<START>/i).filter(block => block.trim()).flatMap(block => [
                { kind, position, role: 'system', content: separator },
                ...parseExampleBlock(block, expand('{{user}}'), expand('{{char}}')).map(message =>
                    ({ kind, position, role: 'system', ...message })),
            ]);
        }
        const role = ['system', 'assistant', 'user'].includes(prompt.role) ? prompt.role : 'system';
        const formatted = kind === 'scenario' ? formatLegacyField(value, formats.scenario_format, '{{scenario}}')
            : kind === 'charPersonality' ? formatLegacyField(value, formats.personality_format, '{{personality}}') : value;
        const content = expandLegacy(formatted);
        const injection = Number.isFinite(prompt.depth)
            ? { depth: Math.max(0, Math.trunc(prompt.depth)), priority: prompt.priority || 0 } : {};
        return [{ kind, position, role, content, ...injection }];
    }).map(item => ({ ...item, content: item.content.trim() })).filter(item => item.content);
}
