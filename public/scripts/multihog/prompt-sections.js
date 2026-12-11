/**
 * Pure section parsing, ordering and transforms shared by the server composer
 * and the Control Room. No host settings, DOM, or extension runtime imports.
 */
import { QUESTS_NARRATOR } from '../extensions/multihog/constants.js';
import { getNpcRelationshipMax } from '../extensions/multihog/src/state/relationship-math.js';
import { buildRelationshipTrackingSysprompt } from '../extensions/multihog/src/state/relationship-prompts.js';
import { buildNarrativePacingSection } from '../extensions/multihog/src/state/narrative-pacing.js';

export const ALL_TOOLS_RNG_SECTION = `<rng_system> All randomness uses two dice tools — internal physics, never explained in-character:

- \`RollTheDice\` (requires \`dc\` set BEFORE rolling): attacks (\`dc\` = target AC), skill checks, saves, and \`1d100\` percentage/existence checks (\`compare: "lte"\`).
- \`RollFlat\` (no \`dc\`): initiative, damage, healing, trap/fall damage, random durations/quantities.

BATCHING & COMBAT EFFICIENCY:

- Never roll one die per turn in slow back-and-forth hops. Issue multiple **parallel** tool calls in the same turn (one formula per call).
- In combat, bundle attack rolls (\`RollTheDice\`) and their corresponding damage rolls (\`RollFlat\`) in the same parallel batch. Discard pre-rolled damage on a miss or if the target is already down.
- On a natural 20 attack roll (crit), double the rolled weapon damage dice (not flat modifiers) using the die breakdown already returned.
- If an early hit kills or incapacitates a combatant before their turn, either discard their pre-rolled actions or resolve surviving NPCs in one follow-up parallel batch.

ROLL FORMAT (strict, shown in italics/parentheses right before or alongside the outcome):

- Attack: *(Attack: 12 [Roll] + 4 [Mod] = 16 vs AC 14 — Hit)*
- Skill / Save: *(Sleight of Hand: DC 15 — Roll: 20 - 1 = 19, Success)*
- Damage / Healing: *(Damage: 1d10 + 3 → 8 piercing)*
- Initiative: *(Initiative: 14 + 2 = 16)*

DC SCALE: Trivial 8 | Easy 14 | Moderate 18 | Hard 23 | Severe 28 | Near-impossible 33+ Unknown skill bonuses: judge from background/archetype + situational mods. </rng_system>`;

export const ALL_TOOLS_COMBAT_SECTION = `<combat>
<combat_start>
Declare all previously-unknown NPC stats (AC, Saves, HP, Combat Line, resistances/etc), then roll initiative for all in a single parallel \`RollFlat\` batch. Caster enemies: list spells by level + slots at introduction (e.g. Cantrips: Fire Bolt; Level 1 (2/2): Magic Missile, Shield) — never a flat comma list.
</combat_start>

<combat_flow>

- Simulate every NPC's actions each round; never {{user}}'s actions. Use spells and abilities intelligently, not just cantrips.
- Use pre-calculated totals from STATE MEMO ([CHARACTER]/[PARTY]/[COMBAT]) — never re-derive/invent bonuses mid-fight. Martials: Combat line Ranged/Melee (N attacks) values. Casters: listed Spell Atk / Spell DC. Slash-separated values ("+X/+Y") = one roll per value.
- State remaining HP after every damage/heal.
- Buffs/debuffs expire on schedule; state initial duration in turns, e.g. Mage Armor (+3 AC, 8h 0m), Heroism (+5 Temp HP, 10 turns), Exhaustion (Disadvantage on Ability Checks, until Long Rest). </combat_flow>
</combat>`;

/** Matches sysprompt section tag names, including bracket-prefixed tags like [PARTY]_mechanics. */
const SYSPROMPT_TAG_NAME = '(?:\\[[^\\]]+\\][\\w_-]*|\\w[\\w_-]*)';

/** Extracts the top-level (non-nested) <tag>...</tag> sections from a raw sysprompt text. */
export function extractTopLevelSections(rawText) {
    const sections = [];
    const re = new RegExp(`<(${SYSPROMPT_TAG_NAME})>([\\s\\S]*?)<\\/\\1>`, 'g');
    let m;
    while ((m = re.exec(rawText || ''))) {
        sections.push({ tag: m[1], content: m[2].trim() });
    }
    return sections;
}


/** True if `content` is empty or just an empty XML wrapper (e.g. <tag>\n\n</tag>). */
export function isBlankSectionContent(content) {
    const trimmed = (content || '').trim();
    if (!trimmed) return true;
    return new RegExp(`^<(${SYSPROMPT_TAG_NAME})>\\s*<\\/\\1>$`).test(trimmed);
}


/**
 * Applies the built-in per-tag content transform (relationship_tracking swap,
 * rng_system disabled-fallback text, quests instruction/hardcore-mode stripping,
 * footer time-format) to one base section in isolation. Returns the full
 * `<tag>...<tag>` block, or '' if the transform determines it should be omitted.
 */
export function transformBaseSectionContent(tag, innerContent, settings) {
    const mods = settings.syspromptModules || {};
    const d100Mode = !settings.allToolsRng && !!settings.diceD100Mode;

    if (settings.allToolsRng && tag === 'rng_system') return ALL_TOOLS_RNG_SECTION;
    if (settings.allToolsRng && tag === 'combat') return ALL_TOOLS_COMBAT_SECTION;

    if (tag === 'narrative') {
        return buildNarrativePacingSection(settings.narrativePacing);
    }

    if (tag === 'CYOA_mode') {
        // CYOA is a separate first-party user-core contribution, never Main.
        return '';
    }

    if (tag === 'relationship_tracking') {
        if (!settings.npcRelationshipBars) return '';
        return `<relationship_tracking>\n${buildRelationshipTrackingSysprompt(getNpcRelationshipMax(settings))}\n</relationship_tracking>`;
    }

    if (tag === 'rng_system' && !settings.rngEnabled) {
        const dieWord = d100Mode ? 'd100' : 'd20';
        let fallbackText = `To resolve actions, simulate a fair ${dieWord} roll internally and maintain all ROLL FORMAT rules.\n\n`;
        let matchedFormat = false;
        if (innerContent.includes('ROLL FORMAT')) {
            const rollFormatMatch = innerContent.match(/(ROLL FORMAT[\s\S]*?)(?=\n\[FALLBACK\]|$)/i);
            if (rollFormatMatch) { fallbackText += rollFormatMatch[1].trim(); matchedFormat = true; }
        } else {
            const l4 = innerContent.match(/4\.\s*(Output[\s\S]*?)(?=\n\[FALLBACK\]|$)/i);
            if (l4) { fallbackText += l4[1].replace(/5\.\s*/g, '').trim(); matchedFormat = true; }
        }
        if (!matchedFormat) {
            fallbackText += `Output rolls as \`[ROLL: 1${dieWord}+Mod vs DC X (Result: Y) -> Outcome]\` or \`[ROLL: 1${dieWord}+Mod (Result: Y) -> Outcome]\`.`;
        }
        return `<rng_system>\n${fallbackText.trim()}\n</rng_system>`;
    }

    // Derive hybrid RNG from committed [COMBAT]. Keep only the active mechanic:
    // live tool
    // rolls outside combat, then the pre-seeded queue during combat.
    if (tag === 'rng_system' && settings.rngEnabled && settings.diceFunctionTool) {
        const combatMatch = (settings.currentMemo || '').match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
        const combatBody = combatMatch?.[1]?.trim() || '';
        const inCombat = !!combatBody && !/^END_COMBAT$/i.test(combatBody);
        const dieWord = d100Mode ? 'd100' : 'd20';
        const toolName = d100Mode ? 'RollTheDiceD100' : 'RollTheDice';
        if (!inCombat) {
            return `<rng_system>\nFor each roll, call ${toolName} with the DC included in the tool parameters; set the DC before seeing the result. Output the DC, roll, and success/failure in parentheses. In combat, prefer batching multiple rolls into a single tool call for efficiency.\n</rng_system>`;
        }

        const queueName = d100Mode ? '[RNG_QUEUE_d100 v7.0]' : '[RNG_QUEUE v7.0]';
        return `<rng_system>\n${queueName} is the sole RNG mechanic — internal physics, never revealed or explained.\n<rng_queue_instructions>\nPop lines in order (1, 2, 3...). Each line has labeled dice (${dieWord}=, d4=, d6=, d8=, d10=, d12=). Queue length 12, wraps on exhaustion.\n- ${dieWord} = attacks/checks. Damage dice = matching label on the same line.\n- Always fold in ability scores/proficiency. Reveal a roll only right before it appears in the narrative.\n</rng_queue_instructions>\n\nROLL FORMAT (strict):\n- Attack: *(Attack: 12 [Roll] + 1 [Mod] = 13 vs AC 14)*\n- Save / effect: *(Dexterity Save: 12 [Roll] + 3 [Mod] = 15 vs DC 14)*\n- Damage: *(Damage: d10 + 3 → 8 piercing)*\n\nDC SCALE: Trivial 8 | Easy 14 | Moderate 18 | Hard 23 | Severe 28 | Near-impossible 33+\n\nUnknown skill bonuses: judge from background/archetype + situational mods.\n[FALLBACK]: No queue provided → simulate a fair ${dieWord} internally, same ROLL FORMAT.\n</rng_system>`;
    }

    if (tag === 'quests') {
        let instruction = QUESTS_NARRATOR;
        if (!mods.questsFrustration) {
            instruction = instruction.replace(/\n?- ?Quest MOOD \(in STATE MEMO, from time pressure \+ FRUSTRATION_COEFF\) should guide questgiver tone for NPC-given quests only\./g, '');
        }
        let result = `<quests>\n${instruction.trim()}\n</quests>`;
        if (!mods.questsDeadlines) {
            result = result.replace(/- Assign an in-world Deadline.*\n/g, '');
            result = result.replace(/- Set auto_fail to true for quests.*\n/g, '');
            result = result.replace(/- If a duration is given.* Day N.*\n/g, '');
        }
        return result;
    }

    if (tag === '[PARTY]_mechanics') {
        let content = innerContent.trim();
        if (mods.party_bench === false) {
            content = content.replace(/\s*<leaving_vs_benching>[\s\S]*?<\/leaving_vs_benching>/i, '').trim();
            content = content.replace(/\s*<bench_ETA_system>[\s\S]*?<\/bench_ETA_system>/i, '').trim();
        } else if (settings.rngEnabled || settings.allToolsRng) {
            const queueName = d100Mode ? '[RNG_QUEUE_d100 v7.0]' : '[RNG_QUEUE v7.0]';
            const dieWord = d100Mode ? 'd100' : 'd20';
            const toolName = d100Mode ? 'RollTheDiceD100' : 'RollTheDice';
            const combatMatch = (settings.currentMemo || '').match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
            const combatBody = combatMatch?.[1]?.trim() || '';
            const inCombat = !!combatBody && !/^END_COMBAT$/i.test(combatBody);
            const useQueue = !settings.diceFunctionTool || inCombat;
            const benchEta = !settings.allToolsRng && useQueue
                ? `On benching, estimate a return ETA. Just before return (never once already in-scene), pop a ${dieWord} from ${queueName} to resolve task success/failure — DC by task difficulty + character suitability. Critical failure = injured return, no return, or similarly severe outcome. This pop is mandatory, always pre-return.`
                : `On benching, estimate a return ETA. Just before return (never once already in-scene), call ${toolName} to resolve task success/failure — DC by task difficulty + character suitability. Critical failure = injured return, no return, or similarly severe outcome. This roll is mandatory, always pre-return.`;
            content = content.replace(
                /<bench_ETA_system>[\s\S]*?<\/bench_ETA_system>/i,
                `<bench_ETA_system>\n${benchEta}\n</bench_ETA_system>`,
            );
        }
        return `<[PARTY]_mechanics>\n${content}\n</[PARTY]_mechanics>`;
    }

    if (tag === 'party_bench') {
        return '';
    }

    if (tag === 'end_of_output_footer') {
        let footerContent = `<end_of_output_footer>\n${innerContent.trim()}\n</end_of_output_footer>`;
        if (settings.use24hTime) {
            footerContent = footerContent.replace(/\[HH:MM AM\/PM\]/g, '[HH:MM] (24-hour clock, NO AM/PM)');
        }
        if (settings.useDdMmYyFormat) {
            footerContent = footerContent.replace(/Day\s+\[X\]/g, '[DD/MM/YYYY]');
        }
        return footerContent;
    }

    // Default: wrap inner content in the section tag
    let result = `<${tag}>\n${innerContent.trim()}\n</${tag}>`;

    // ── d100 Mode substitutions ─────────────────────────────────────────────
    // Applied last so they work across all sections (rng_system, constraints, etc.)
    if (d100Mode) {
        result = result
            .replace(/\bRollTheDice\b/g, 'RollTheDiceD100')
            .replace(/\[RNG_QUEUE v7\.0\]/g, '[RNG_QUEUE_d100 v7.0]')
            .replace(/\[\/RNG_QUEUE\]/g, '[/RNG_QUEUE_d100]')
            .replace(/\b1d20\b/g, '1d100')
            .replace(/\bd20\b/gi, 'd100')
            .replace(/(?:The\s+)?first\s+number\s+in\s+each\s+entry\s+is\s+the\s+d100\s+result/gi, 'Each entry in the queue is a d100 result')
            .replace(/(queue\s+length(?:\s+is|:)\s+)12/gi, '$130');
    }

    return result;
}

/**
 * Reconciles settings.syspromptSectionOrder against the live set of base tags and
 * orderable library entries (everything except unlocked_base overrides, which ride
 * along on their base:<tag> slot instead of getting their own order entry). Drops
 * stale keys, appends missing base tags defensively, and inserts any new library
 * entries right before base:constraints (matching the legacy "append before
 * <constraints>" behavior) or at the end if there's no constraints row.
 * Mutates + returns settings.syspromptSectionOrder.
 * @param {object} settings
 * @param {{tag:string, content:string}[]} baseSections - from extractTopLevelSections()
 * @returns {string[]}
 */
export function normalizeSectionOrder(settings, baseSections) {
    if (!Array.isArray(settings.syspromptSectionOrder)) settings.syspromptSectionOrder = [];
    settings.syspromptSectionOrder = settings.syspromptSectionOrder.map(key =>
        key === 'base:party_join_leave' ? 'base:[PARTY]_mechanics' : key,
    );
    (settings.customSyspromptLibrary || []).forEach(p => {
        if (p.baseTag === 'party_join_leave') p.baseTag = '[PARTY]_mechanics';
    });
    const library = settings.customSyspromptLibrary || [];
    const orderableLibKeys = new Set(library
        .filter(p => p.origin !== 'unlocked_base' || p._chatSetupMember === false)
        .map(p => `lib:${p.id}`));
    const baseKeys = baseSections.map(s => `base:${s.tag}`);
    const baseKeySet = new Set(baseKeys);

    let order = settings.syspromptSectionOrder.filter(key => {
        if (key.startsWith('base:')) return baseKeySet.has(key);
        if (key.startsWith('lib:')) return orderableLibKeys.has(key);
        return false;
    });

    baseKeys.forEach(key => {
        if (order.includes(key)) return;
        const fileIdx = baseKeys.indexOf(key);
        let insertAt = order.length;
        for (let i = fileIdx - 1; i >= 0; i--) {
            const earlierPos = order.indexOf(baseKeys[i]);
            if (earlierPos !== -1) {
                insertAt = earlierPos + 1;
                break;
            }
        }
        if (insertAt === order.length) {
            for (let i = fileIdx + 1; i < baseKeys.length; i++) {
                const laterPos = order.indexOf(baseKeys[i]);
                if (laterPos !== -1) {
                    insertAt = laterPos;
                    break;
                }
            }
        }
        order.splice(insertAt, 0, key);
    });

    // Keep CYOA_mode directly above constraints when reconciling saved order.
    const cyoaKey = 'base:CYOA_mode';
    const constraintsKey = 'base:constraints';
    const cyoaIdx = order.indexOf(cyoaKey);
    const constraintsIdxForCyoa = order.indexOf(constraintsKey);
    if (cyoaIdx !== -1 && constraintsIdxForCyoa !== -1 && cyoaIdx > constraintsIdxForCyoa) {
        order.splice(cyoaIdx, 1);
        order.splice(constraintsIdxForCyoa, 0, cyoaKey);
    }

    const newLibKeys = [...orderableLibKeys].filter(key => !order.includes(key));
    if (newLibKeys.length) {
        const constraintsIdx = order.indexOf('base:constraints');
        if (constraintsIdx === -1) {
            order.push(...newLibKeys);
        } else {
            order.splice(constraintsIdx, 0, ...newLibKeys);
        }
    }

    settings.syspromptSectionOrder = order;
    return order;
}
