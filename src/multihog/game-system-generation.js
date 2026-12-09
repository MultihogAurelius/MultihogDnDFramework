import { MultihogStateError } from './errors.js';
import { resolvePromptSettings } from '../../public/scripts/multihog/managed-main.js';
import { normalizeTemplatePersona } from '../../public/scripts/multihog/template-persona.js';
import { normalizeGmContent } from '../../public/scripts/extensions/multihog/src/state/sysprompt-content.js';
import { parseWizardResponse, extractTagBlock } from '../../public/scripts/multihog/game-system-contract.js';
import { normalizeGameSystemWizardContextPrefs, buildGameSystemWizardModuleExamplesContext, buildGameSystemWizardStoryContext } from '../../public/scripts/extensions/multihog/src/features/game-system-wizard-context.js';
import { loadPromptSources } from './prompt-sources.js';
import * as prompts from './game-system-prompts.js';

const modes = ['draft', 'gm', 'tracker', 'both', 'iterate', 'section-create', 'section-edit'];
const invalid = message => new MultihogStateError(message, 'INVALID_GAME_SYSTEM_INTENT', 400);
const bounded = (value, limit, required = false) => typeof value === 'string' && value.length <= limit && (!required || value.trim());

export function validateGameSystemIntent(intent) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent) || intent.kind !== 'game-system'
        || !modes.includes(intent.mode) || !bounded(intent.description, 8000, intent.mode === 'draft' || intent.mode.startsWith('section-'))
        || Object.keys(intent).some(key => !['kind', 'mode', 'description', 'systemPrompt', 'effectOwner', 'drivers', 'gmTag', 'trackerTag', 'gmContent', 'trackerContent', 'trackerLabel', 'includeTracker', 'iterationFeedback', 'targetId'].includes(key))) throw invalid('A known Wizard operation and bounded instructions are required.');
    for (const [key, limit] of Object.entries({ systemPrompt: 64000, gmContent: 32000, trackerContent: 32000, trackerLabel: 160, iterationFeedback: 8000, targetId: 160 })) {
        if (intent[key] !== undefined && !bounded(intent[key], limit)) throw invalid(`Invalid Wizard ${key}.`);
    }
    if (intent.effectOwner !== undefined && !['gm', 'tracker'].includes(intent.effectOwner)) throw invalid('Unknown effect owner.');
    if (intent.includeTracker !== undefined && typeof intent.includeTracker !== 'boolean') throw invalid('includeTracker must be boolean.');
    if (intent.drivers !== undefined && (!intent.drivers || typeof intent.drivers !== 'object' || Array.isArray(intent.drivers)
        || Object.keys(intent.drivers).some(key => !['time', 'gmAnnotation', 'statedFact'].includes(key))
        || Object.values(intent.drivers).some(value => typeof value !== 'boolean'))) throw invalid('Drivers must be explicit boolean options.');
    for (const key of ['gmTag', 'trackerTag']) if (intent[key] !== undefined && (typeof intent[key] !== 'string'
        || !new RegExp(key === 'gmTag' ? (intent.mode === 'section-edit' ? '^[a-zA-Z][a-zA-Z0-9_]{0,63}$' : '^[a-z][a-z0-9_]{0,63}$') : '^[A-Z][A-Z0-9_]{0,63}$').test(intent[key]))) throw invalid('Wizard tags must retain their typed identity.');
    if (['gm', 'both', 'iterate', 'section-edit'].includes(intent.mode) && !intent.gmTag) throw invalid('The narrator section tag is required.');
    if (['tracker', 'both'].includes(intent.mode) || (intent.mode === 'iterate' && intent.includeTracker !== false)) {
        if (!intent.trackerTag) throw invalid('The tracker tag is required.');
    }
    if (intent.mode === 'iterate' && (!bounded(intent.iterationFeedback, 8000, true) || !bounded(intent.gmContent, 32000, true))) throw invalid('Iteration requires a draft and requested changes.');
    if (intent.mode === 'section-edit' && !intent.targetId?.trim()) throw invalid('An immutable library item ID is required.');
    if (intent.mode.startsWith('section-') && Object.keys(intent).some(key => !['kind', 'mode', 'description', 'targetId', 'gmTag'].includes(key))) throw invalid('Section operations cannot supply browser prompt bodies or model policy.');
}

function committedContext(settings, context) {
    const { database, chatId, components, inputRevisions } = context;
    const parts = [];
    const examples = buildGameSystemWizardModuleExamplesContext(settings);
    if (examples) parts.push(examples);
    if (!chatId) return parts;
    const prefs = normalizeGameSystemWizardContextPrefs(settings);
    if (prefs.lookbackAll || prefs.lookback) {
        const rows = database.prepare(`SELECT payload_json FROM chat_messages WHERE chat_id = ?
            AND COALESCE(json_extract(payload_json, '$.is_system'), 0) != 1
            AND trim(COALESCE(json_extract(payload_json, '$.mes'), '')) != '' ORDER BY ordinal DESC LIMIT ?`)
            .all(chatId, prefs.lookbackAll ? -1 : prefs.lookback).reverse().map(row => JSON.parse(row.payload_json));
        const story = buildGameSystemWizardStoryContext(rows, settings);
        if (story) parts.push(`RECENT STORY CONTEXT (use only when relevant to the requested mechanic):\n<story_context>\n${story}\n</story_context>`);
    }
    if (prefs.injectLore) {
        const scope = database.prepare('SELECT state_json, revision FROM scope_state WHERE scope_id = ?').get(chatId);
        const state = scope ? JSON.parse(scope.state_json) : {};
        const ids = new Set([...(state.activeRouterKeys || []), ...(state.keywordActivatedKeys || []), ...(state.activeWorldKeys || [])]);
        const entries = database.prepare(`SELECT e.public_id, e.label, e.content, e.revision FROM entries e
            JOIN scope_books s ON s.lorebook_id = e.lorebook_id WHERE s.scope_id = ?
            AND e.public_id IN (SELECT value FROM json_each(?)) ORDER BY e.id`).all(chatId, JSON.stringify([...ids]));
        inputRevisions.wizardLoreScope = Number(scope?.revision || 0);
        inputRevisions.wizardLoreEntries = entries.map(row => ({ id: row.public_id, revision: Number(row.revision) }));
        if (entries.length) parts.push(`ACTIVE LOREBOOK AGENT CONTEXT:\n<active_lore>\n${entries.map(row => `### ${row.label}\n${row.content}`).join('\n\n')}\n</active_lore>`);
    }
    if (prefs.injectMemo && components.tracker?.value.currentMemo) {
        const memo = components.tracker.value.currentMemo.replace(/\[QUESTS\][\s\S]*?\[\/QUESTS\]/gi, '').replace(/\(\([^)]*\)\)/g, '').trim();
        if (memo) parts.push(`CURRENT STATE TRACKER MEMO:\n<state_memo>\n${memo}\n</state_memo>`);
    }
    return parts;
}

export function buildGameSystemPayload(intent, values, main, context) {
    validateGameSystemIntent(intent);
    const settings = resolvePromptSettings(values);
    const chat = context.chatId ? context.database.prepare('SELECT metadata_json FROM chats WHERE id = ?').get(context.chatId) : null;
    const sources = loadPromptSources({ ...context, chat });
    context.inputRevisions.nativeSettings = sources.nativeSettingsRevision;
    const templatePersonaNames = [sources.player?.name || sources.persona?.name].filter(name => name?.length >= 2 && name.length <= 128);
    const policy = { macroExpansion: 'literal', outputCleanup: templatePersonaNames.length ? 'template-persona' : 'none',
        providerStreaming: true, resultContract: 'game-system-v1',
        mode: intent.mode, gmTag: intent.gmTag, trackerTag: intent.trackerTag, includeTracker: intent.includeTracker !== false,
        templatePersonaNames };
    let payload;
    if (intent.mode === 'section-create') {
        payload = { messages: [
            { role: 'system', content: 'You are a D&D system prompt section generator. Return ONLY the XML section.' },
            { role: 'user', content: `Create a new system prompt section for this request:\n${intent.description}\n\nCURRENT MAIN (avoid duplicating its rules):\n${main || settings.systemPromptTemplate || ''}\n\nReturn exactly one complete <snake_case_tag>...</snake_case_tag> block, with a unique descriptive tag. Write specific mechanics in concise second-person instructions to the Narrator (10–30 lines), not "The GM must". Reference {{user}} for the player character. No explanation or markdown fences.` },
        ] };
    } else if (intent.mode === 'section-edit') {
        const matches = (settings.customSyspromptLibrary || []).filter(item => item.id === intent.targetId && item.origin === 'unlocked_base' && item.baseTag === intent.gmTag && item._chatSetupMember !== false);
        if (matches.length !== 1) throw new MultihogStateError('The targeted unlocked section does not exist uniquely in this setup.', 'GAME_SYSTEM_TARGET_NOT_FOUND', 404);
        payload = { messages: [
            { role: 'system', content: `You are an expert D&D system-prompt editor. Revise the section below based on the user's requested changes. Return ONLY the updated <${intent.gmTag}>...</${intent.gmTag}> block — no explanation, no markdown fences. Reference {{user}} for the player character; never hardcode the current persona name.` },
            { role: 'user', content: `CURRENT CONTENT:\n${matches[0].content}\n\nREQUESTED CHANGES:\n${intent.description}` },
        ] };
    } else {
        settings.wizardContext = committedContext(settings, context);
        const { description, systemPrompt, effectOwner = 'tracker', drivers, gmTag, trackerTag } = intent;
        switch (intent.mode) {
            case 'draft': payload = prompts.generateGameSystemDraft(settings, description, systemPrompt, effectOwner); break;
            case 'gm': payload = prompts.regenerateGmSection(settings, description, gmTag, drivers, trackerTag, effectOwner, systemPrompt); break;
            case 'tracker': payload = prompts.regenerateTrackerModule(settings, description, trackerTag, drivers, effectOwner, systemPrompt); break;
            case 'both': payload = prompts.regenerateBothHalves(settings, description, gmTag, trackerTag, drivers, effectOwner, systemPrompt); break;
            case 'iterate': payload = prompts.iterateGameSystemDraft(settings, intent); break;
        }
    }
    return { ...payload, tools: [], policy };
}

/** Strict AI response contract. The permissive import parser remains only for explicit text imports. */
export function parseGeneratedGameSystem(content, policy) {
    const fail = () => { throw new MultihogStateError('The provider did not return the complete requested Wizard blocks.', 'INVALID_GAME_SYSTEM_OUTPUT', 422); };
    if (!bounded(content, 96000, true) || /```|<\/?(?:script|iframe|html|body|style)\b|[\x00-\x08\x0b\x0c\x0e-\x1f]/i.test(content)) fail();
    const raw = normalizeTemplatePersona(content.trim(), policy.templatePersonaNames || []);
    if (policy.mode.startsWith('section-')) {
        const match = raw.match(/^<([a-zA-Z][a-zA-Z0-9_]{0,63})>([\s\S]+)<\/\1>$/);
        if (!match || !match[2].trim() || (policy.mode === 'section-create' && !/^[a-z][a-z0-9_]*$/.test(match[1]))
            || (policy.mode === 'section-edit' && match[1] !== policy.gmTag)
            || new RegExp(`<\/?${match[1]}(?:>|\s)`, 'i').test(match[2])) fail();
        return { section: policy.mode === 'section-edit' ? normalizeGmContent(match[1], raw) : raw };
    }
    const tokens = [...raw.matchAll(/<meta\b[^>]*\/>|<(gm_section|tracker_module)\b[^>]*>[\s\S]*?<\/\1>/g)];
    if (!tokens.length || tokens.map(match => match[0]).join('').replace(/\s/g, '') !== raw.replace(/\s/g, '')) fail();
    const names = tokens.map(match => match[1] || 'meta');
    if (new Set(names).size !== names.length) fail();
    const attributes = {};
    for (const token of tokens) {
        const name = token[1] || 'meta';
        const opening = token[0].match(/^<\w+\b([^>]*?)(?:\/?>)/)?.[1] || '';
        const pairs = [...opening.matchAll(/([a-z_]+)="([^"<>]*)"/g)];
        if (opening.replace(/([a-z_]+)="([^"<>]*)"/g, '').trim() || new Set(pairs.map(pair => pair[1])).size !== pairs.length) fail();
        const allowed = name === 'meta' ? ['name', 'icon', 'needs_tracker', 'driver_time', 'driver_gm_annotation', 'driver_stated_fact', 'effect_owner', 'value_authority']
            : name === 'gm_section' ? ['tag'] : ['tag', 'label', 'icon'];
        if (pairs.some(pair => !allowed.includes(pair[1]) || pair[2].length > 160)) fail();
        attributes[name] = Object.fromEntries(pairs.map(pair => [pair[1], pair[2]]));
    }
    const meta = attributes.meta;
    if (meta && (!meta.name?.trim() || ['needs_tracker', 'driver_time', 'driver_gm_annotation', 'driver_stated_fact'].some(key => meta[key] !== undefined && !['true', 'false'].includes(meta[key]))
        || ['effect_owner', 'value_authority'].some(key => meta[key] !== undefined && !['gm', 'tracker'].includes(meta[key]))
        || (meta.needs_tracker !== 'false' && !names.includes('tracker_module')) || (meta.needs_tracker === 'false' && names.includes('tracker_module')))) fail();
    const required = policy.mode === 'draft' ? ['meta'] : policy.mode === 'gm' ? ['gm_section'] : policy.mode === 'tracker' ? ['tracker_module']
        : policy.mode === 'iterate' && !policy.includeTracker ? ['gm_section'] : ['gm_section', 'tracker_module'];
    if (required.some(name => !names.includes(name)) || (policy.mode !== 'draft' && names.some(name => !required.includes(name)))) fail();
    const gm = extractTagBlock(raw, 'gm_section'), tracker = extractTagBlock(raw, 'tracker_module');
    if ((!gm && !tracker) || (gm && (!/^[a-z][a-z0-9_]{0,63}$/.test(gm.attrs.tag || '') || !gm.content.trim()))
        || (tracker && (!/^[A-Z][A-Z0-9_]{0,63}$/.test(tracker.attrs.tag || '') || !tracker.content.trim()))
        || (gm && policy.gmTag && gm.attrs.tag !== policy.gmTag) || (tracker && policy.trackerTag && tracker.attrs.tag !== policy.trackerTag)
        || /<\/?(?:gm_section|tracker_module)\b/.test([gm?.content, tracker?.content].filter(Boolean).join('\n'))) fail();
    const parsed = parseWizardResponse(raw);
    if (policy.mode === 'draft') return parsed;
    if (policy.mode === 'gm') return { gmContent: parsed.gmContent };
    if (policy.mode === 'tracker') return { attrs: tracker.attrs, content: parsed.trackerContent };
    return { gmContent: parsed.gmContent, trackerContent: parsed.trackerContent, trackerLabel: tracker?.attrs.label || '', trackerIcon: tracker?.attrs.icon || '' };
}
