// Preserved Wizard instructions; only the server assembles model requests.
import { composeWizardArchitectPrompt, getEffectiveWizardSystemPrompt, buildDriverGuidance, sanitizeSnakeTag, sanitizeUpperTag } from '../../public/scripts/multihog/game-system-contract.js';
import { getMarkerLibraryKeys, MARKER_TYPE_MAP } from '../../public/scripts/multihog/rendering-markers.js';
const RENDERING_TAGS_LIBRARY = getMarkerLibraryKeys().map(key => `((${key})) ${MARKER_TYPE_MAP[key].example}`);
const buildWizardMechanicUserPrompt = (settings, task) => [...(settings.wizardContext || []), task].join('\n\n');

export function generateGameSystemDraft(settings, description, systemPrompt, effectOwner = 'tracker') {
    const sp = composeWizardArchitectPrompt(systemPrompt || getEffectiveWizardSystemPrompt(settings), effectOwner);
    const userPrompt = buildWizardMechanicUserPrompt(settings, `Describe the mechanic:\n${description}`);
    return { messages: [{ role: 'system', content: sp }, { role: 'user', content: userPrompt }] };
}

export function regenerateGmSection(settings, description, gmTag, drivers, trackerTag = '', effectOwner = 'tracker', systemPrompt) {
    const base = composeWizardArchitectPrompt(systemPrompt || getEffectiveWizardSystemPrompt(settings), effectOwner);
    const systemPromptFull = `${base}\n\n---\n\nCURRENT TASK: Rewrite ONLY the GM-facing section for the mechanic described below. Return ONLY:\n<gm_section tag="${gmTag}">\n...instructions...\n</gm_section>\nNo explanation, no markdown fences, no other text. Reference {{user}} for the player. Be comprehensive but concise (10-30 lines).\n\nCRITICAL: Inner content must be SECOND PERSON (you/your) — direct instructions to the Narrator. Never write "The GM must" or any third-person reference to the narrator.\n\nCRITICAL: gm_section must NEVER track totals, restate current scores, or duplicate tracker accounting.\n\n${buildDriverGuidance(drivers, gmTag, trackerTag, effectOwner)}`;
    const userPrompt = buildWizardMechanicUserPrompt(settings, `Mechanic description:\n${description}`);
    return { messages: [{ role: 'system', content: systemPromptFull }, { role: 'user', content: userPrompt }] };
}

export function regenerateTrackerModule(settings, description, trackerTag, drivers, effectOwner = 'tracker', systemPrompt) {
    const renderingHints = RENDERING_TAGS_LIBRARY.join('\n  - ');
    const base = composeWizardArchitectPrompt(systemPrompt || getEffectiveWizardSystemPrompt(settings), effectOwner);
    const systemPromptFull = `${base}\n\n---\n\nCURRENT TASK: Rewrite ONLY the tracker module instructions for the mechanic described below. Return ONLY:\n<tracker_module tag="${trackerTag}" label="Display Label" icon="emoji">\n...instructions, including a sample [${trackerTag}] ... [/${trackerTag}] format block using rendering markers like:\n  - ${renderingHints}\n</tracker_module>\nNo explanation, no markdown fences, no other text.\n\nCRITICAL: Inner content must be SECOND PERSON (you/your) — direct instructions to the State Tracker. Never write "The tracker maintains…", "The State Tracker must…", or any third-person reference to the tracker as an external entity.\n\nCRITICAL: This module EXCLUSIVELY owns running totals, bars, threshold tables, and tier labels — the gm_section must never duplicate this. When scanning for inline annotations, say "narrative output" / "the latest narrative output" — NEVER "GM's output" or "GM's narration".\n\n${buildDriverGuidance(drivers, '', trackerTag, effectOwner)}`;
    const userPrompt = buildWizardMechanicUserPrompt(settings, `Mechanic description:\n${description}`);
    return { messages: [{ role: 'system', content: systemPromptFull }, { role: 'user', content: userPrompt }] };
}

export function regenerateBothHalves(settings, description, gmTag, trackerTag, drivers, effectOwner = 'tracker', systemPrompt) {
    const renderingHints = RENDERING_TAGS_LIBRARY.join('\n  - ');
    const base = composeWizardArchitectPrompt(systemPrompt || getEffectiveWizardSystemPrompt(settings), effectOwner);
    const systemPromptFull = `${base}\n\n---\n\nCURRENT TASK: Rewrite BOTH halves of the mechanic described below so they are fully coherent with each other. Return ONLY:\n<gm_section tag="${gmTag}">\n...instructions...\n</gm_section>\n<tracker_module tag="${trackerTag}" label="Display Label" icon="emoji">\n...instructions, including a sample [${trackerTag}] ... [/${trackerTag}] format block using rendering markers like:\n  - ${renderingHints}\n</tracker_module>\nNo explanation, no markdown fences, no other text. Reference {{user}} for the player. Be comprehensive but concise (10-30 lines each).\n\nCRITICAL: gm_section inner content must be SECOND PERSON (you/your) — never "The GM must". CRITICAL: tracker_module inner content must ALSO be SECOND PERSON (you/your) addressing the State Tracker directly — never "The tracker maintains…". CRITICAL: gm_section must NEVER track totals, restate current scores, or duplicate tracker accounting — the tracker_module EXCLUSIVELY owns totals, bars, thresholds, and tier labels.\n\n${buildDriverGuidance(drivers, gmTag, trackerTag, effectOwner)}\n\nSince both halves are generated together: magnitude/recovery guidance for restorative actions belongs ONLY in gm_section (rough common-sense guide). Tracker recovery must be "apply stated change, else common sense" — NEVER a duplicated Minor/Moderate/Major table. If effect_owner="gm", threshold numbers live in gm_section; the tracker still reports values/labels without restating mechanical effect prose.`;
    const userPrompt = buildWizardMechanicUserPrompt(settings, `Mechanic description:\n${description}`);
    return { messages: [{ role: 'system', content: systemPromptFull }, { role: 'user', content: userPrompt }] };
}

export function iterateGameSystemDraft(settings, {
    description = '',
    iterationFeedback = '',
    gmTag,
    gmContent,
    includeTracker = true,
    trackerTag,
    trackerContent = '',
    trackerLabel = '',
    drivers,
    effectOwner = 'tracker',
    systemPrompt,
}) {
    const renderingHints = RENDERING_TAGS_LIBRARY.join('\n  - ');
    const tag = sanitizeUpperTag(trackerTag);
    const snakeTag = sanitizeSnakeTag(gmTag);

    let outputFormat = `Return ONLY:\n<gm_section tag="${snakeTag}">\n...revised instructions...\n</gm_section>`;
    if (includeTracker) {
        outputFormat += `\n<tracker_module tag="${tag}" label="Display Label" icon="emoji">\n...revised instructions, including a sample [${tag}] ... [/${tag}] format block using rendering markers like:\n  - ${renderingHints}\n</tracker_module>`;
    }

    const base = composeWizardArchitectPrompt(systemPrompt || getEffectiveWizardSystemPrompt(settings), effectOwner);
    const systemPromptFull = `${base}\n\n---\n\nREVISION MODE: The user already has a draft game system and wants specific revisions — NOT a from-scratch rewrite. ${outputFormat}\nNo explanation, no markdown fences, no other text. Reference {{user}} for the player. Be comprehensive but concise (10-30 lines per half).\n\nCRITICAL: gm_section inner content must be SECOND PERSON (you/your) — never "The GM must". CRITICAL: tracker_module inner content must ALSO be SECOND PERSON (you/your) addressing the State Tracker directly — never "The tracker maintains…". CRITICAL: gm_section must NEVER track totals, restate current scores, or duplicate tracker accounting.\n\n${buildDriverGuidance(drivers, snakeTag, tag, effectOwner)}\n\nITERATION RULES:\n- Preserve everything in the current draft that the user did NOT ask to change.\n- Apply the user's feedback precisely. Magnitude/recovery guides belong only in gm_section; tracker recovery stays "stated change, else common sense" — never duplicate a magnitude table into the tracker. If thresholds or annotation formats change, keep the effect-owner split coherent across halves.\n- Do not rename tags unless the user explicitly asks to.\n- Never output the literal placeholder text "YOUR_TAG" or a bare standalone "TAG" — use the actual tracker tag (${tag}).`;

    let currentDraft = `<gm_section tag="${snakeTag}">\n${gmContent}\n</gm_section>`;
    if (includeTracker && trackerContent.trim()) {
        currentDraft += `\n<tracker_module tag="${tag}" label="${trackerLabel || tag}">\n${trackerContent}\n</tracker_module>`;
    }

    const userPrompt = buildWizardMechanicUserPrompt(settings, `Original mechanic description:
${description || '(not provided)'}

CURRENT DRAFT (revise this — do not discard and restart unless the feedback requires it):
${currentDraft}

User's iteration feedback (apply these changes):
${iterationFeedback}`);

    return { messages: [{ role: 'system', content: systemPromptFull }, { role: 'user', content: userPrompt }] };
}
