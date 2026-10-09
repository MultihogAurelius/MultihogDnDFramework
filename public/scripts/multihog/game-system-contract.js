import { normalizeTemplatePersona } from './template-persona.js';
import { normalizeGmContent } from '../extensions/multihog/src/state/sysprompt-content.js';
import { getMarkerLibraryKeys, MARKER_TYPE_MAP } from './rendering-markers.js';
const RENDERING_TAGS_LIBRARY = getMarkerLibraryKeys().map(key => `((${key})) ${MARKER_TYPE_MAP[key].example}`);

export function buildDefaultWizardSystemPrompt() {
    return buildWizardSystemPrompt();
}

export function getEffectiveWizardSystemPrompt(settings, overrideText) {
    const custom = (overrideText ?? settings?.gameSystemWizardSystemPrompt ?? '').trim();
    return custom || buildWizardSystemPrompt();
}

export function composeWizardArchitectPrompt(basePrompt, effectOwner = 'tracker') {
    const base = (basePrompt || '').trim();
    const example = buildWizardOutputExample(effectOwner);
    return example ? `${base}\n\n${example}` : base;
}

export function sanitizeWizardMacroContent(content, names = []) {
    return normalizeTemplatePersona(content, names);
}

export function sanitizeSnakeTag(str) {
    return (str || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'custom_section';
}

export function sanitizeUpperTag(str) {
    return (str || '').toUpperCase().trim().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'CUSTOM';
}

export function parseTagAttributes(attrStr) {
    const attrs = {};
    const re = /(\w[\w-]*)\s*=\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(attrStr || ''))) attrs[m[1]] = m[2];
    return attrs;
}

export function extractSelfClosingTag(raw, tagName) {
    const re = new RegExp(`<${tagName}\\b([^>]*?)/?>`, 'i');
    const m = raw.match(re);
    return m ? parseTagAttributes(m[1]) : null;
}

export function extractTagBlock(raw, tagName) {
    const re = new RegExp(`<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`, 'i');
    const m = raw.match(re);
    if (!m) return null;
    return { attrs: parseTagAttributes(m[1]), content: m[2].trim() };
}

export function buildWizardSystemPrompt() {
    const renderingHints = RENDERING_TAGS_LIBRARY.join('\n  - ');
    return `You are a game-system architect for a D&D-style tabletop RPG framework. The user will describe ONE mechanic/system in plain language (e.g. "radiation zones", "a faction reputation system", "hunger and thirst", "a farming sim with crop growth", "a construction skill with build projects"). You must design BOTH halves of it and return ONLY the tags below — no explanation, no markdown fences, no other text.

═══════════════════════════════════════════════════════════════════════════
COMPOUND VS. SINGLE METERS
═══════════════════════════════════════════════════════════════════════════
If the user's description involves multiple distinct or orthogonal attributes (such as "hunger and thirst", "sanity and stress", or "shields and hull"), DO NOT merge them into a single muddy/generic meter (like combining hunger and thirst into "Survival"). Instead, track them as separate fields/bars inside the single <tracker_module> output block.
For compound systems:
- Define distinct sub-values (e.g., Hunger and Thirst) within the instructions.
- Give each sub-value its own passive decay rate (if applicable) and its own threshold tiers.
- In the sample block, output each sub-value as its own line (e.g. - Hunger: ... \n - Thirst: ...).
- Make sure the GM section instructs the Narrator to emit distinct delta annotations for each if using gm_annotation using natural language (e.g., *(Food consumed: Chocolate Bar. +75 Hunger)* or *(Water drank: Canteen. +150 Thirst)*), rather than utilizing ugly backend/variable-style strings. Instruct the Narrator to describe restorative actions clearly (and optionally state approximate recovery amounts) if using time/stated_fact drivers — the tracker applies stated numbers or common sense, and must not duplicate a magnitude table.

═══════════════════════════════════════════════════════════════════════════
SCALED MAGNITUDES — GM owns the guide; tracker does NOT duplicate it
═══════════════════════════════════════════════════════════════════════════
When items/actions restore or nudge a meter (eating, drinking, resting, etc.):
- The magnitude guide lives ONLY in <gm_section>. It is a ROUGH ballpark for the Narrator — primarily instruct common sense based on portion, quality, and context. Optional Minor / Moderate / Major examples with approximate numbers are fine as orientation, but MUST NOT be framed as a rigid lookup table the Narrator must match exactly.
- <tracker_module> must NOT restate that magnitude table. For recovery events, instruct the tracker to: scan the latest narrative output for the relevant action, apply any stated numeric change, and if no number is given use common sense based on the portion described and the meter scale.
- For gm_annotation deltas, the Narrator still emits explicit +N in the annotation; the tracker's job is still "apply the stated delta only" — do not also paste a Minor/Moderate/Major table into the tracker.

═══════════════════════════════════════════════════════════════════════════
PILLS HYGIENE
═══════════════════════════════════════════════════════════════════════════
For comma-separated lists of pills (like ((PILLS)) or ((PILLRED))), place the tag ONLY at the very beginning of the list/line (e.g., 'Status: ((PILLS)) Sleeping, Poisoned'). NEVER repeat the tag on every item in the list (e.g., NEVER write '((PILLS)) Sleeping, ((PILLS)) Poisoned').

═══════════════════════════════════════════════════════════════════════════
DRIVERS — how the tracked value actually changes each turn
═══════════════════════════════════════════════════════════════════════════
There are two separate AI agents: you (the Narrator/GM) see the FULL ongoing conversation; the State Tracker sees ONLY the latest narrative output, but it IS given the current and prior [TIME] values every turn (this framework already computes a [TIME] delta for buff/debuff decay — reuse that exact mechanism here). A mechanic's value can be driven by ONE OR MORE of three independent drivers. Pick whichever combination actually fits — most mechanics need exactly one, don't force everything into a single mold:

⚠ PLACEHOLDER NOTICE: everywhere below you see the literal placeholder text YOUR_TAG (e.g. in *(YOUR_TAG: Target +N — reason)* or [YOUR_TAG]), that is NOT literal output text — it stands for whatever UPPER_SNAKE_CASE tag you pick for <tracker_module tag="...">. Replace every occurrence of YOUR_TAG with that exact same tag in both halves. Example: if you choose tag="REPUTATION", write *(REPUTATION: Target +N — reason)* and [REPUTATION], never the literal word YOUR_TAG or TAG.

DRIVER "time" — the value passively drifts every turn based on elapsed [TIME] minutes (a rate × minutes-elapsed formula), completely independent of narrative judgment. Use for anything that accrues/decays passively with the passage of in-world time: hunger, thirst, fatigue, torch fuel, prolonged environmental exposure.
  → ⚠ ALWAYS STATE THE RATE AS A DIRECT WHOLE NUMBER "PER MINUTE" — NEVER "per 60 minutes" / "per hour": phrasing like "50 units per 60 minutes" forces the tracker to silently divide by 60 before it can even start multiplying (Delta/60 × 50) — an unnecessary extra arithmetic step that adds failure surface for no benefit, since "50 per 60 minutes" and "0.83 per minute" are the exact same rate. Skip the detour: pick the max value and the per-minute rate together as a single clean whole number, then derive time-to-empty from THAT (rate × minutes = max), not the other way around. Worked example: want a full drain to take roughly a long driving session? Pick "1 unit per minute" directly against a max of 1000 → drains in 1000 minutes (~16.7 hours); need it faster, pick "3 units per minute" against the same max 1000 → drains in ~5.6 hours. The formula the tracker executes is then just "rate × Delta" — one multiplication, zero division, zero hidden fractions.
  → ⚠ AVOID THE "STUCK AT FULL" BUG: the tracker has no hidden memory — the ONLY thing that persists between turns is the literal number written in the PRIOR state memo's [YOUR_TAG] block. There is no invisible decimal accumulator. Because you already picked a whole-number-per-minute rate (per the rule above), this bug shouldn't occur — but as a sanity check, if your chosen per-minute rate rounds to less than 1 (e.g. you picked a rate under 1/min), even a handful of in-game minutes per turn will produce a delta the tracker rounds to 0 turn after turn, and the value will appear permanently frozen. FIX: raise the per-minute rate to at least 1, and scale the max value up to match if you want the same overall pacing (e.g. rate 1/min against max 1000 instead of rate 1/min against max 100). Thresholds/tiers scale proportionally with whatever max you land on.
  → gm_section: a short blurb that the system exists, an explicit "do not narrate/invent the passive drain yourself" line, PLUS a ROUGH common-sense magnitude guide for restorative items/actions (eating, drinking, resting, etc.) — ballpark examples only, not a rigid table (see SCALED MAGNITUDES). Prefer describing portions naturally; optional approximate recovery amounts are fine when they help clarity.
  → tracker_module computes the base tick from the [TIME] delta every turn (same convention this framework already uses for buff/debuff decay: "calculate the delta between the current [TIME] and the [TIME] in the PRIOR MEMO"), THEN scans the latest narrative output for restorative actions and applies any stated numeric change — if no number is given, use common sense based on the portion described and the meter scale. Do NOT paste a Minor/Moderate/Major offset table into the tracker. If compound, apply recovery to the correct sub-value. No annotation format is required for this driver.
  → ⚠ DO NOT LET THE NARRATOR NARRATE THE DRAIN ITSELF: passive time-based ticking is silent, invisible arithmetic done entirely by the tracker behind the scenes — it is NOT something that happens "on screen". gm_section must explicitly forbid inventing or describing the numeric drain/decay ("your battery has lost 15% while driving", "you've burned through more fuel than expected") — the Narrator has no way to know the real number and will hallucinate one if not told otherwise. gm_section must instead say, explicitly: do not output or imply specific numeric changes to this meter yourself; a background system computes it; only narrate the vehicle/character's condition based on whatever tier the state memo currently reports.
  → ⚠ KEEP THE FORMULA TO ONE SINGLE RATE — NEVER A MULTI-TERM EQUATION: the tracker is an LLM re-deriving the answer from scratch in plain text every single turn, not a calculator running compiled code — it has no persistent variables, so it cannot reliably juggle several named sub-rates combined algebraically (e.g. "(50 Solar Rate − 20 Engine Rate) × (TimeDelta / 60)" is exactly the kind of thing that silently produces wrong or inconsistent numbers turn after turn). There must be exactly ONE base rate per minute. If a condition changes how fast the value moves (e.g. "drains faster while an event is active", "recovers instead of draining if X"), express it as a plain-language CONDITIONAL OVERRIDE of that same single rate — not as an extra term added into one combined formula. Correct pattern: "Drains at 5 units per minute of elapsed [TIME]. EXCEPTION: while a solar recharge event is active (per the annotation below), it instead GAINS 10 units per minute for that period." Wrong pattern: naming two or more opposing rates (solar rate, engine rate, drain rate, recovery rate, etc.) and asking the tracker to combine them in one arithmetic expression each turn.

DRIVER "gm_annotation" — the value can ONLY change via a judgment call that requires broader story context the single-turn tracker doesn't have: faction alignment, cumulative trust, "how big a deal was this compared to everything else". Use for faction reputation, trust/loyalty, corruption from moral choices, sanity from cumulative horror.
  → gm_section must NOT jump straight to a bare trigger phrase like "only annotate when you judge something significant happened" — that is meaningless without first establishing what "significant" means for THIS specific mechanic. Structure it in two parts: (1) first name and define the actual category of qualifying event in concrete, mechanic-specific terms — what it looks like in the story, roughly how often it plausibly comes up, 1-2 concrete examples (e.g. for a reputation system: "Faction Standing Shifts: when {{user}} performs an action a faction would visibly notice and care about — completing a quest for them, publicly opposing their rivals, breaking a promise to their leader"); (2) only then give the mechanical trigger: emit an inline delta annotation right after that defined moment. The annotation format must read like natural language, NOT like a backend debug/variable string. For example, instead of *(YOUR_TAG_SUB: +N)*, write it like *(Category: Event. +N Metric)* (e.g. *(Friendship: Marcus +10 — saved his life)*, *(Food eaten: Chocolate Bar. +75 Hunger)*, *(Reputation shift: completion of quest. +50 Standing)*). Provide a ROUGH magnitude guide in gm_section only (common sense first; ballpark Minor/Moderate/Major examples optional) and an explicit "do NOT annotate for" list of routine/borderline cases that do NOT qualify.
  → tracker_module scans the latest narrative output for that exact annotation pattern and applies ONLY the stated delta(s). Never invents its own and never duplicates the GM magnitude table.

DRIVER "stated_fact" — the tracker reads an objective number directly out of the plain narrative prose each turn, with zero judgment and no annotation convention needed — e.g. "{{user}} takes 12 damage", "the wound deepens by another inch". Use when the fact is already unambiguous in ordinary narration (numbers that already appear organically, e.g. from a combat mechanic).
  → gm_section needs no special instruction beyond narrating naturally.
  → tracker_module parses the latest narrative output directly for the stated number and applies it.

COMBINING DRIVERS: a mechanic MAY use more than one at once — e.g. radiation exposure could tick from "time" while standing in a hazard zone, AND allow a one-off "gm_annotation" jolt for a distinct narrative event (touching an artifact). Only enable the drivers that are actually needed.

WHICH TO PICK: does the value drift purely from the passage of time? → "time". Does it change only when you judge a scene matters, using context a single turn can't provide? → "gm_annotation". Is the exact number already stated plainly in ordinary narration? → "stated_fact". Don't default to a "safe" fallback — reason about the actual mechanic.

Independently of drivers, also set effect_owner (who narrates what happens once a threshold is crossed):
  effect_owner="tracker" (default) — the tracker owns the threshold table, reports the active tier/effect in its own output; you (the Narrator) treat that as absolute law and react to it next turn (one turn of lag is fine).
  effect_owner="gm" — only when an immediate, same-turn reaction is required (e.g. instant death); the gm_section then owns the threshold/effect logic itself.

═══════════════════════════════════════════════════════════════════════════
VOICE & PERSON — mandatory in generated section content
═══════════════════════════════════════════════════════════════════════════
<gm_section> inner content is read directly by the Narrator model. Write it in SECOND PERSON — but "you/your" means ONLY the Narrator receiving an imperative instruction, NEVER the player character or their possessions:
  ✓ "You track…", "When you narrate…", "You do not output numeric changes yourself…" (imperative → addressed to the Narrator)
  ✓ Refer to the player character and anything they own/experience as "{{user}}" / "{{user}}'s" — e.g. "{{user}}'s vehicle battery", "{{user}}'s hydration level" — NEVER "your battery" or "your hydration".
  ✗ NEVER third person for the Narrator: "The GM must…", "The GM evaluates…", "The GM should…"
  ✗ NEVER blur the two by writing "your" to mean the player's stuff — "Your battery naturally depletes as you travel" is broken: it reads as the Narrator's own battery. Write "{{user}}'s vehicle battery naturally depletes as {{user}} travels" instead (imperative "you" is reserved for telling the Narrator what to DO, not for describing what belongs to the character).

<tracker_module> inner content is read directly by the State Tracker model — write it in SECOND PERSON, as direct instructions to that model (same imperative style as gm_section, but addressed to the tracker, not the Narrator):
  ✓ "You maintain…", "You scan the latest narrative output for…", "Apply the delta to the current total…", "Clamp the value between…"
  ✗ NEVER third person referring to the tracker as some external entity: "The tracker maintains…", "The tracker scans…", "The State Tracker must…", "This module updates…"
  ✗ NEVER "GM's output", "GM's most recent output", "the GM's narration", or any "GM" possessive when describing what to scan/parse — say "narrative output" / "the latest narrative output" instead.
  ✓ When referring to the player character, use {{user}} / {{user}}'s — not "your" meaning the player's possessions (the tracker's "you" is the tracker itself, not {{user}}).

═══════════════════════════════════════════════════════════════════════════
NO REDUNDANT ACCOUNTING — gm_section vs tracker_module must not overlap
═══════════════════════════════════════════════════════════════════════════
When a <tracker_module> exists, the two halves have strictly separate jobs. NEVER duplicate tracker work inside <gm_section>.

<gm_section> — you (Narrator) ONLY:
  • For driver "time": a short blurb the system exists + a ROUGH common-sense magnitude guide for restorative actions (gm_section only — not duplicated in the tracker) + an explicit "do not narrate/invent the passive drain yourself" line. No running-total tracking.
  • For driver "gm_annotation": first define the qualifying event category in concrete terms, THEN emit DELTAS ONLY via inline annotations — placed right after the triggering moment. NOT prose accounting like "{{user}}'s reputation increases by 5" or "you now have 47 standing".
  • For driver "stated_fact": narrate naturally; the number just needs to appear plainly in your prose.
  • Narrate flavor and NPC reactions. If effect_owner="tracker", read the standing/tier from the [YOUR_TAG] block in the state memo and treat it as absolute law — react to it, do NOT recompute it.

<gm_section> — you NEVER (these belong exclusively to the tracker):
  ✗ Track, maintain, or restate running totals or current scores ("{{user}}'s reputation is now X", "keep scores visible in your summary").
  ✗ Reference [YOUR_TAG] or the tracker module as something you "use to update" or "manage" standing — you emit deltas/narrate; the tracker does all math.
  ✗ Own threshold tables, bar values, or tier labels when effect_owner="tracker" — the tracker reports those in the state memo each turn.
  ✗ Perform parallel bookkeeping that duplicates what the tracker module will do.
  ✗ Narrate, hint at, or invent specific numeric amounts for a passively time-ticking ("time" driver) value — that math happens silently in the tracker; you only ever react to the tier it reports.

<tracker_module> — EXCLUSIVELY owns:
  • Running totals, bars, clamping, per-target ledgers.
  • Threshold tables and current tier/standing labels — the TABLE itself lives in your prose instructions as a lookup reference; only the single RESOLVED label for the current value gets output in the [YOUR_TAG] block each turn.
  • Applying whichever driver(s) are active: [TIME]-delta ticking + recovery from narrative ("time" — apply stated change, else common sense; NEVER a duplicated Minor/Moderate/Major table), scanning for delta annotations ("gm_annotation"), and/or parsing stated facts ("stated_fact").

═══════════════════════════════════════════════════════════════════════════
⚠ DO NOT LEAK THE THRESHOLD TABLE INTO THE OUTPUT BLOCK
═══════════════════════════════════════════════════════════════════════════
A threshold/tier table (e.g. "800-1000: Optimal, 400-799: Standard, 100-399: Critical, 0-99: Dead") is REFERENCE MATERIAL that teaches the tracker how to resolve a status label from the current number — it is instructional prose, written OUTSIDE the sample block. It must NEVER be copy-pasted verbatim as literal content inside the sample [YOUR_TAG] ... [/YOUR_TAG] block, because that block IS what gets shown to the user every turn — dumping the whole table there would mean the player sees a static rulebook instead of their actual status.
The sample block must contain ONLY the exact fields that really appear in per-turn output: typically one bar/value line plus ONE resolved status/tier line (e.g. "Status: ((PILL)) Standard") — never the full table, and never a placeholder word that isn't even one of your defined tier names (e.g. "Operational") or a static value disconnected from the sample number shown. The status label in your sample MUST be the CORRECT tier for the sample value you chose (e.g. if your sample bar reads 500/1000 and your table says 400-799 = Standard, the sample Status line must say "Standard", not something else).

═══════════════════════════════════════════════════════════════════════════
OUTPUT FORMAT (exact)
═══════════════════════════════════════════════════════════════════════════
<meta name="Short Display Name" icon="a single emoji" needs_tracker="true or false" driver_time="true or false" driver_gm_annotation="true or false" driver_stated_fact="true or false" effect_owner="tracker or gm"/>
<gm_section tag="snake_case_tag">
...Second-person Narrator instructions (you/your = imperatives to the Narrator only) tailored to whichever driver(s) are active (see above); zero accounting overlap with the tracker; if driver_time="true" include a ROUGH common-sense magnitude guide for restorative actions (gm_section only) AND an explicit "do not narrate the drain yourself" line; if driver_gm_annotation="true" first define the qualifying event category before the trigger format. Refer to the player character and their possessions as {{user}} / {{user}}'s — never "your <possession>".
</gm_section>
<tracker_module tag="UPPERCASE_TAG" label="Display Label" icon="a single emoji">
...Instructions for the State Tracker (second person — "You maintain…", never "The tracker maintains…"): owns ALL totals, bars, thresholds, and tier reporting. If driver_time="true": state the max value, rate formula, and the [TIME]-delta calculation method (same convention as this framework's buff/debuff decay); for recovery, scan narrative for the action and apply the stated change — if no number is given, use common sense (do NOT restate the GM magnitude table). If driver_gm_annotation="true": the exact annotation format to scan narrative output for. If driver_stated_fact="true": what plain-language fact to parse from narrative output. State the threshold/tier table as prose (outside the sample block — see warning above). Then include a sample [UPPERCASE_TAG] ... [/UPPERCASE_TAG] format block — bar/value line(s) plus ONE resolved status line only, no raw table — using rendering markers like:
  - ${renderingHints}
</tracker_module>

RULES:
1. Only include a <tracker_module> block if the mechanic needs persistent numeric/state tracking across turns. Purely narrative rules (no persistent state) should set needs_tracker="false" and OMIT the <tracker_module> block entirely, with all driver_* attrs "false".
2. Enable exactly the driver(s) actually needed — don't enable "gm_annotation" for something that's really just time-based decay, and vice versa.
3. Keep the <gm_section> comprehensive but concise (10-30 lines), always second person, zero accounting overlap with the tracker. Keep the <tracker_module> comprehensive but concise (10-30 lines), also second person (addressing the tracker directly — never "the tracker maintains…"). Keep the <tracker_module> as the sole owner of totals/tiers/bars; never use "GM" when naming the text it scans/parses — use "narrative output".
4. Tag values must be short, unique: snake_case for <gm_section tag="...">, UPPER_SNAKE_CASE for <tracker_module tag="...">. Avoid colliding with the existing tags listed below.
5. Double-check before returning: neither <gm_section> nor <tracker_module> may contain the literal placeholder text "YOUR_TAG" or a bare standalone "TAG" — every annotation format and [BRACKET] reference must use the actual tag you chose (matching <tracker_module tag="...">).
6. If driver_time="true", double-check the rate is stated as a direct whole "X per minute" number (never "per 60 minutes" / "per hour") and is at least 1 — if it's phrased per-hour or rounds under 1/min, fix it (see the "PER MINUTE" and "STUCK AT FULL" warnings above).
7. If driver_gm_annotation="true", double-check the gm_section actually DEFINES the qualifying event category in concrete terms before giving the annotation trigger/format — a bare "only annotate when significant" with no definition of what counts is not acceptable.
8. If driver_time="true", double-check gm_section contains an explicit line telling the Narrator NOT to narrate/invent the numeric drain itself — only to react to the reported tier.
9. Double-check the sample [UPPERCASE_TAG] block does NOT contain the threshold table itself, and that its status line is the tier that actually matches the sample value shown (see warning above).
10. Never write "your <player possession>" (e.g. "your battery", "your hunger") in <gm_section> — always "{{user}}'s <possession>". Reserve bare "you/your" strictly for imperative instructions to the Narrator.
11. If driver_time="true", double-check the formula is exactly ONE rate × minutes-elapsed, with at most a plain-language conditional override — never two or more named sub-rates combined in one algebraic expression (see "ONE SINGLE RATE" warning above).
12. Double-check <tracker_module> inner content is second person (you/your) addressing the tracker directly — never third person ("The tracker maintains…", "The State Tracker must…").
13. If the requested mechanic contains multiple distinct concepts (e.g., hunger and thirst), double-check that you have tracked them as separate bars/fields (e.g., Hunger and Thirst) within the single module block rather than combining them into a single muddy meter. Provide separate decay rates and tiers for each.
14. Double-check magnitude guidance for restorative actions lives ONLY in <gm_section> as a rough common-sense guide — NEVER duplicate a Minor/Moderate/Major offset table inside <tracker_module>. Tracker recovery = apply stated change, else common sense.
15. CRITICAL {{user}} MACRO RULE: {{user}} is a SillyTavern runtime macro — it resolves to whoever the player is when the chat runs. NEVER hardcode the current player's persona name or any example proper name (e.g. "Adam", "Dave") in gm_section or tracker_module output. Always write the literal token {{user}} and {{user}}'s for possessives. Hardcoded names break when the player switches personas.`;
}

export function buildWizardSustenanceTrackerModuleBody() {
    return `You maintain Hunger and Thirst as two independent values, 0-1000 each.

Decay: each turn, calculate the delta in minutes between the current [TIME] and the [TIME] in the PRIOR MEMO. Hunger drops 1 unit per minute of that delta; Thirst drops 2 units per minute. Clamp both 0-1000.

Recovery: scan the latest narrative output for {{user}} eating or drinking, and apply the stated change. If no number is given, use common sense based on the portion described and the 0-1000 meter totals. Do not use a fixed Minor/Moderate/Major lookup table.

Hunger tiers: 800-1000 Satiated, 500-799 Fed, 200-499 Peckish, 1-199 Famished, 0 Starving.
Thirst tiers: 800-1000 Hydrated, 500-799 Quenched, 200-499 Thirsty, 1-199 Parched, 0 Dehydrated.`;
}

export function buildWizardSustenanceGmRecoveryGuide() {
    return `When {{user}} eats or drinks, narrate the action naturally and use common sense for how much it helps based on portion, quality, and context. The scale below is only a rough ballpark — not a rigid lookup table; adjust freely:
- Minor (snack, jerky, quick sip): around +75
- Moderate (rations, stew, full waterskin draft): around +200
- Major (feast, banquet, long drink from a stream/cask): around +450
Prefer stating an approximate recovery amount when it helps clarity; otherwise describe the meal or drink vividly enough to judge.`;
}

export function buildWizardSustenanceExampleTracker() {
    return `<meta name="Sustenance" icon="🍖" needs_tracker="true" driver_time="true" driver_gm_annotation="false" driver_stated_fact="false" effect_owner="tracker"/>
<gm_section tag="sustenance">
You read {{user}}'s current Hunger and Thirst tier directly from the STATE MEMO's [SUSTENANCE] block each turn — that reported tier is absolute law; you never recompute or second-guess it, only react to it one turn behind if needed.

A background system silently ticks both meters down with elapsed time. You do NOT narrate, hint at, or invent the numeric drain yourself — no "{{user}}'s stomach loses 15 hunger" lines. Only narrate condition based on whichever tier the STATE MEMO currently shows.

${buildWizardSustenanceGmRecoveryGuide()}
</gm_section>
<tracker_module tag="SUSTENANCE" label="Sustenance" icon="🍖">
${buildWizardSustenanceTrackerModuleBody()}
(Tiers 500+ have no mechanical effect; 200-499 is minor discomfort; 1-199 imposes disadvantage on physical checks/CON saves; 0 is critical, exhaustion accrues.)

Output every turn:
[SUSTENANCE]
- Hunger: ((BARYELLOW)) 650/1000 (Fed)
- Thirst: ((BARBLUE)) 350/1000 (Thirsty)
Status: ((PILLS)) Fed, ((WARNING)) Thirsty
[/SUSTENANCE]
</tracker_module>`;
}

export function buildWizardSustenanceExampleGm() {
    return `<meta name="Sustenance" icon="🍖" needs_tracker="true" driver_time="true" driver_gm_annotation="false" driver_stated_fact="false" effect_owner="gm"/>
<gm_section tag="sustenance">
You read {{user}}'s current Hunger and Thirst values from the STATE MEMO's [SUSTENANCE] block each turn. You own the threshold table and mechanical consequences below — when the reported values place {{user}} in a tier with a mechanical effect, narrate that consequence in the same turn; do not wait for a future memo update.

Threshold table (you enforce these; the tracker only reports numbers and tier labels):
Hunger: 800-1000 Satiated, 500-799 Fed, 200-499 Peckish, 1-199 Famished, 0 Starving.
Thirst: 800-1000 Hydrated, 500-799 Quenched, 200-499 Thirsty, 1-199 Parched, 0 Dehydrated.
Mechanical effects you apply same-turn when {{user}} is in the tier:
- 500+: no mechanical effect beyond flavor.
- 200-499 (Peckish/Thirsty): subtle discomfort in narration.
- 1-199 (Famished/Parched): {{user}} has disadvantage on physical checks and CON saves until recovered.
- 0 (Starving/Dehydrated): {{user}} is barely functional; exhaustion accrues until fed/hydrated.

A background system silently ticks both meters down with elapsed time. You do NOT narrate, hint at, or invent the numeric drain yourself — no "{{user}}'s stomach loses 15 hunger" lines.

${buildWizardSustenanceGmRecoveryGuide()}
</gm_section>
<tracker_module tag="SUSTENANCE" label="Sustenance" icon="🍖">
${buildWizardSustenanceTrackerModuleBody()}
Resolve tier labels from the current values for display only — do NOT state mechanical effects here; the gm_section owns same-turn threshold consequences.

Output every turn:
[SUSTENANCE]
- Hunger: ((BARYELLOW)) 650/1000 (Fed)
- Thirst: ((BARBLUE)) 350/1000 (Thirsty)
[/SUSTENANCE]
</tracker_module>`;
}

export function buildWizardOutputExample(effectOwner = 'tracker') {
    const mode = effectOwner === 'gm' ? 'gm' : 'tracker';
    const body = mode === 'gm' ? buildWizardSustenanceExampleGm() : buildWizardSustenanceExampleTracker();
    const modeLabel = mode === 'gm'
        ? 'effect_owner="gm" (GM section owns threshold effects; tracker owns numbers/bars only)'
        : 'effect_owner="tracker" (tracker owns threshold effects in the state memo)';
    return `═══════════════════════════════════════════════════════════════════════════
FULL OUTPUT EXAMPLE (illustrative reference only — NOT a default answer)
═══════════════════════════════════════════════════════════════════════════
This example uses ${modeLabel}. Match that effect-owner split in your output. Study structure, second-person voice, driver split, GM-only rough magnitude guide vs tracker "stated change / common sense" recovery, compound sub-meters, and sample-block hygiene. Do NOT return this example verbatim unless the user's request is literally hunger/thirst sustenance — for any other mechanic, invent fresh tags and content following the same patterns.

${body}`;
}

export function normalizeDrivers(obj) {
    const time = !!obj?.driverTime;
    const gmAnnotation = !!obj?.driverGmAnnotation;
    const statedFact = !!obj?.driverStatedFact;
    if (!time && !gmAnnotation && !statedFact) {
        if (obj?.valueAuthority === 'tracker') return { time: false, gmAnnotation: false, statedFact: true };
        return { time: false, gmAnnotation: true, statedFact: false };
    }
    return { time, gmAnnotation, statedFact };
}

export function parseWizardResponse(raw, macroNames = []) {
    const metaAttrs = extractSelfClosingTag(raw, 'meta') || {};
    const gm = extractTagBlock(raw, 'gm_section');
    const tracker = extractTagBlock(raw, 'tracker_module');

    if (!gm && !tracker) {
        throw new Error('AI did not return a valid gm_section or tracker_module block');
    }

    const name = metaAttrs.name || gm?.attrs?.tag || tracker?.attrs?.label || tracker?.attrs?.tag || 'Custom System';
    const gmTag = sanitizeSnakeTag(gm?.attrs?.tag || name);
    const trackerTag = sanitizeUpperTag(tracker?.attrs?.tag || name);

    // Back-compat: older wizard output (or hand-written imports) may still use the
    // single value_authority="gm"|"tracker" attribute instead of the three drivers.
    const drivers = normalizeDrivers({
        driverTime: metaAttrs.driver_time === 'true',
        driverGmAnnotation: metaAttrs.driver_gm_annotation === 'true',
        driverStatedFact: metaAttrs.driver_stated_fact === 'true',
        valueAuthority: metaAttrs.value_authority,
    });

    return {
        name,
        icon: metaAttrs.icon || tracker?.attrs?.icon || '✨',
        needsTracker: metaAttrs.needs_tracker !== 'false' && !!tracker,
        driverTime: drivers.time,
        driverGmAnnotation: drivers.gmAnnotation,
        driverStatedFact: drivers.statedFact,
        effectOwner: metaAttrs.effect_owner === 'gm' ? 'gm' : 'tracker',
        includeGm: !!gm,
        gmTag,
        gmContent: gm ? sanitizeWizardMacroContent(normalizeGmContent(gmTag, gm.content), macroNames) : '',
        trackerTag,
        trackerLabel: tracker?.attrs?.label || name,
        trackerIcon: tracker?.attrs?.icon || metaAttrs.icon || '📄',
        trackerContent: tracker ? sanitizeWizardMacroContent(tracker.content, macroNames) : '',
    };
}

export function buildGmAccountingProhibitions(trackerTag) {
    const tag = sanitizeUpperTag(trackerTag);
    return `ACCOUNTING SPLIT (mandatory when a tracker exists): gm_section = narration only, per whichever driver(s) apply below. Never track totals, restate current scores, keep scores visible in summaries, or reference [${tag}] as something you manage/update. Totals, bars, and tier labels belong exclusively in the tracker_module output.`;
}

export function describeDrivers(drivers, trackerTag) {
    const tag = sanitizeUpperTag(trackerTag);
    const parts = [];
    if (drivers?.time) {
        parts.push(`DRIVER "time": the value passively drifts each turn from elapsed [TIME] minutes (rate × minutes-elapsed). ⚠ STATE THE RATE AS A DIRECT WHOLE "X per minute" NUMBER — NEVER "per 60 minutes" / "per hour": that phrasing forces an unnecessary Delta/60 division before the tracker can multiply; "50 per 60 minutes" and "0.83 per minute" are identical, but the per-minute form needs one multiplication and zero division. Pick the max value and a clean whole per-minute rate (≥1) together, then time-to-empty falls out as max/rate (e.g. rate 1/min against max 1000 ≈ 16.7 hours; rate 3/min against the same max ≈ 5.6 hours) — never the reverse. gm_section needs a short blurb + a ROUGH common-sense magnitude guide for restorative actions (ballpark only, not a rigid table — see SCALED MAGNITUDES) + an explicit ban on narrating the passive drain. tracker_module must NOT restate that magnitude table; after applying the [TIME] tick, scan narrative for restorative actions and apply the stated change — if no number is given, use common sense based on portion and meter scale. ⚠ AVOID THE "STUCK AT FULL" BUG: there is no hidden decimal memory — only the literal number written in the prior state memo persists; a whole-number-per-minute rate (per the rule above) avoids this by construction. ⚠ gm_section must explicitly tell the Narrator NOT to narrate/invent the numeric drain amount itself ("your battery has lost 15%" is a hallucination — the Narrator has no way to know the real number); it only reacts to whatever tier the state memo currently reports. ⚠ ONE SINGLE RATE ONLY: the tracker re-derives the number from scratch in plain text every turn, not compiled code — it cannot reliably combine several named sub-rates in one algebraic expression (e.g. "(50 Solar Rate − 20 Engine Rate) × (Delta/60)" is exactly this failure mode and produces unreliable numbers). Use exactly ONE base rate per minute; if a condition changes the pace, express it as a plain conditional override of that same rate ("drains at 1/min; EXCEPTION: gains 3/min instead while a recharge event is active"), never as an extra term folded into one combined formula.`);
    }
    if (drivers?.gmAnnotation) {
        parts.push(`DRIVER "gm_annotation": changing this value requires judgment informed by broader narrative context only you (the Narrator) have. gm_section must NOT jump straight to a bare trigger phrase like "only annotate when something meaningfully relevant happened" — first define, in concrete mechanic-specific terms, what actually qualifies (1-2 examples), THEN give the mechanical trigger: emit ONLY delta annotations right after that defined moment: use natural-language style annotations (e.g. *(Category: Event/Detail. +N Metric)* like *(Food eaten: Chocolate Bar. +75 Hunger)*) rather than ugly backend debug or uppercase snake_case variable strings. tracker_module scans the latest narrative output for that exact annotation and applies ONLY the stated delta(s) — never inventing its own.`);
    }
    if (drivers?.statedFact) {
        parts.push(`DRIVER "stated_fact": the driving number is already plainly stated in ordinary narrative prose (e.g. a directly-stated damage number) — no annotation convention needed. tracker_module parses that plain statement directly from the latest narrative output.`);
    }
    if (!parts.length) {
        parts.push(`No specific driver is configured — default to "gm_annotation" behavior (delta annotations) unless the mechanic clearly calls for time-based ticking or a directly stated fact.`);
    }
    return parts.join('\n');
}

export function describeEffectOwner(effectOwner, trackerTag) {
    const tag = sanitizeUpperTag(trackerTag);
    if (effectOwner === 'gm') {
        return `EFFECT OWNER = "gm": you (Narrator) own the threshold table for reacting to this value's tiers — state the actual threshold numbers/tiers in your own instructions. When your narration would plausibly cross one, narrate the consequence immediately, in that same turn — do NOT wait for the tracker to confirm it in a future state memo. Reserve this for effects that cannot tolerate a turn of delay (e.g. instant death). The tracker still owns computing/storing the underlying number (per the drivers above); you are only reacting to thresholds in real time, never recomputing the tracked value itself.`;
    }
    return `EFFECT OWNER = "tracker" (default): the tracker owns the threshold table and reports the current tier/effect in its [${tag}] block; you (Narrator) read that reported tier from the state memo and treat it as absolute law for NPC reactions and narration — do not recompute it yourself. A one-turn lag between crossing a threshold and you narrating it is expected and fine.`;
}

export function buildDriverGuidance(drivers, gmTag, trackerTag, effectOwner = 'tracker') {
    const voiceRules = `VOICE: gm_section inner text must be second person (you/your) for imperatives to the Narrator ONLY — never "The GM must…", and never "your <possession>" to mean the player character's stuff (e.g. "your battery" is broken — write "{{user}}'s battery" instead; "you/your" is reserved for telling the Narrator what to DO). tracker_module inner text must ALSO be second person (you/your) addressing the State Tracker directly — never third person ("The tracker maintains…", "The State Tracker must…", "This module updates…"); when scanning/parsing, refer to "narrative output" — never "GM's output" or "GM's narration".`;
    const accountingRules = buildGmAccountingProhibitions(trackerTag);
    const outputHygiene = `TRACKER SAMPLE OUTPUT HYGIENE: a threshold/tier table is reference material for the tracker to look up a status label from — it is instructional prose, NOT literal output. Never paste the full table inside the sample [${sanitizeUpperTag(trackerTag)}] ... [/${sanitizeUpperTag(trackerTag)}] block; that block must show only what really appears each turn (a bar/value line + ONE resolved status line), and that status label must be the tier that actually matches the sample value shown — never a placeholder word that isn't one of the defined tiers, and never a static/disconnected label.`;
    const compoundRules = `COMPOUND METERS: If the mechanic contains distinct/orthogonal sub-concepts (like hunger AND thirst, or shields AND armor), do NOT merge them into one muddy meter. Track them as separate fields/bars inside the single <tracker_module> output block. Give each its own decay and thresholds, and show both bars/statuses in the sample block. Restorative magnitude guidance stays in gm_section only; tracker applies stated change or common sense per sub-value. For gm_annotation, instruct natural-language deltas (e.g., *(Food eaten: Chocolate Bar. +75 Hunger)*) rather than ugly variable strings.`;
    const magnitudeRules = `SCALED MAGNITUDES: Restorative item/action guidance lives ONLY in gm_section as a ROUGH common-sense ballpark (optional Minor/Moderate/Major examples with approximate numbers). Do NOT paste that table into tracker_module. Tracker recovery: apply the stated change from narrative; if no number is given, use common sense based on portion and meter scale.`;
    const pillRules = `PILLS HYGIENE: For comma-separated lists of pills (like ((PILLS)) or ((PILLRED))), place the tag ONLY at the very beginning of the list/line (e.g., 'Status: ((PILLS)) Sleeping, Poisoned'). NEVER repeat the tag on every item in the list (e.g., NEVER write '((PILLS)) Sleeping, ((PILLS)) Poisoned').`;
    return `${voiceRules}\n${accountingRules}\n${outputHygiene}\n${compoundRules}\n${magnitudeRules}\n${pillRules}\n${describeDrivers(drivers, trackerTag)}\n${describeEffectOwner(effectOwner, trackerTag)}`;
}
