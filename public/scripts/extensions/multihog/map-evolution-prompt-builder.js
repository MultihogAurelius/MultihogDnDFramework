/** Pure Map Evolution prompt composition shared by server-owned jobs. */
export const EVOLUTION_AUTHORITY_CONTRACT = "AUTHORITATIVE TIME-SCALE CONTRACT\n- The supplied Last Evolved timestamp is the scheduler watermark for this exact site.\n- Use both the latest elapsed duration and the accumulated per-site Evolution backlog to calibrate amount and breadth: accumulation, decay, arrivals, movement, and how many living groups act. A short latest gap permits only correspondingly small developments within that gap, but repeated short gaps and quiet checkpoints accumulate rather than resetting the site's trajectory.\n- Minutes: one local reaction can be enough. Hours with several living CREATURE/GROUP assets: several occupants may act in this same transaction if that is plausible. Independent occupants may all act, but they do not necessarily act if it makes sense for them to stay where they were. Do not spend the whole tick moving a single patrol.\n- Co-located groups are not automatically enemies. same-room occupancy may be talk, shared work, a joint project, downtime, or a fight. Hostile kinds may hang around or cooperate on an archetype-fitting project. Continue open threads.\n- Do not return noop solely because the latest interval is short. Consider cumulative quiet time and prior commits; a trajectory may continue, complicate, culminate, resolve, or reverse when plausible.\n- Manual and site-exit triggers do not imply a standard interval. Never substitute the configured interval for the actual elapsed duration.\n- If elapsed time is unknown, remain conservative and do not invent a long unattended period.\n\nAUTHORITATIVE WORLD REPORT CONTRACT\n- World Report excerpts are directional macro pressure, never pre-decided map deltas.\n- Choose the concrete local realization yourself from the current map state.\n- Do not duplicate pressure already realized through play or Map Updater; preserve it and mark already_realized_by_play.\n- Newer pressure may reverse, resolve, transform, or supersede an older direction while plausible aftermath remains.\n- Return report_outcomes for every supplied report ID. This bookkeeping field is removed before transaction validation.\n\nAUTHORITATIVE CAUSAL THREAD CONTRACT\n- Every material operation needs cause. DEAD/DESTROYED also needs actor.\n- Open threads are unfinished plots you may continue. Return to baseline (customary patrol, settled vigil, going back to forage after the disturbance ends) is thread_status resolved, not a new open thread.\n- Omitted thread_status defaults to open — set resolved or transformed explicitly when the plot ends or changes shape.\n- Do not invent a killer when actor is unknown.\n- Third-party killing is allowed when it makes logical and narrative sense.\n\nAUTHORITATIVE RECENT STORY CONTRACT\n- RECENT STORY may be present or empty. The contract is the same either way.\n- When present, read it as global recent play and apply only facts that affect THIS site.\n- Map Updater does not run on background maps. Reconcile contradictions here: if a CREATURE/GROUP is still ACTIVE on this map but recent play establishes they left, went elsewhere, or joined the party elsewhere, use SET_ASSET LEFT when the identity should stay traceable, or REMOVE_ASSET when play clearly treats them as gone without needing a local record.\n- Do not import unrelated player-centric events from other maps. When empty, do not invent party actions.";
import { formatDungeonMapForEvolution, normalizeMapSiteKind } from './dungeon-reality.js';
import { formatEvolutionThreadLine, formatEvolutionElapsedMinutes, stripEvolutionDigestSitePrefix } from './map-evolution-lib.js';

function formatWorldReportPressures(reports) {
    if (!Array.isArray(reports) || reports.length === 0) {
        return '(No unconsumed World Report pressure applies to this location.)';
    }
    return reports.map(report =>
        `### ${report.periodLabel || 'World Report'} [report_id: ${report.reportId}]\n${report.excerpt}`,
    ).join('\n\n');
}

function formatEvolutionThreads(threads) {
    const openLines = (threads.open || []).map(entry => formatEvolutionThreadLine({ ...entry, status: 'open', compressed: false }));
    const recentLines = (threads.entries || []).map(entry => formatEvolutionThreadLine(entry));
    const open = openLines.length
        ? openLines.join('\n')
        : '(No open causal threads are retained for this site.)';
    const recent = recentLines.length
        ? recentLines.join('\n')
        : '(No attributed map changes are retained as threads yet.)';
    return `Open threads (latest per subject):
${open}
${threads.truncated ? '(Only the most recent bounded portion of the thread ledger is shown.)\n' : ''}Recent attributed events (DIGEST lines are already-compressed closed history; do not treat them as live open plots):
${recent}`;
}

function formatEvolutionBacklog(backlog, siteRoot = '') {
    const lines = backlog.entries.map(entry => {
        const outcome = entry.kind === 'commit' ? 'MATERIAL COMMIT' : 'QUIET CHECKPOINT';
        const interval = entry.elapsedMinutes >= 0
            ? formatEvolutionElapsedMinutes(entry.elapsedMinutes)
            : 'Unknown interval';
        const passes = entry.kind === 'quiet' && entry.passes > 1 ? ` across ${entry.passes} passes` : '';
        const operation = entry.operationId ? ` [operation_id: ${entry.operationId}]` : '';
        const summary = stripEvolutionDigestSitePrefix(entry.summary, siteRoot);
        return `- ${entry.at} — ${outcome}${passes}${operation}; accumulated preceding time: ${interval}; ${summary}`;
    });
    const history = lines.length
        ? lines.join('\n')
        : '(No prior Map Evolution checkpoints are retained for this site.)';
    return `Recent trajectory represented, including the current gap: ${backlog.representedElapsed}
Quiet time accumulated since the most recent material commit, including the current gap: ${backlog.quietElapsed}
${backlog.truncated ? '(Only the most recent bounded portion of the trajectory is shown.)\n' : ''}${history}`;
}

function formatFailure(errors) {
    return JSON.stringify({
        ok: false,
        retryable: true,
        code: errors?.[0]?.code || 'INVALID_MAP_TRANSACTION',
        errors: errors || [],
        hint: 'Correct only the rejected fields and retry with the same operation_id. Nothing from the rejected commit was written.',
    }, null, 2);
}

function kindPolicy(kind) {
    if (kind === 'SETTLEMENT') {
        return 'SETTLEMENT: district, BUILDING, OBJECT, and occupant change is expected when logical. BUILDING is an ordinary structure; OBJECT is a prop. Never create/promote SUBDUNGEON or SUBINTERIOR—CreateAreaMap owns peer-map promotion. Several districts or groups may change in one tick. Preserve play-established reality.';
    }
    if (kind === 'INTERIOR') {
        return 'INTERIOR: evolve ordinary room-scale occupancy, schedules, projects, access, and wear conservatively. Do not manufacture dungeon danger; respect NONE/LOW threat and established purpose.';
    }
    return 'DUNGEON: restock and new occupants are expected when they make logical and narrative sense. Living CREATURE/GROUP assets may act independently each tick — patrol, forage, rest, fortify, clash, talk, hang around, or pursue an archetype-fitting project — or stay put when that makes sense. Hostile kinds may cooperate or share downtime; same-room is not automatically a fight. Hours elapsed with several living groups may mean several operations, not one patrol MOVE, but idle occupants are allowed. Original factions, rival adventurers, scavengers, wildlife, or anyone the site could attract. Do not revive DESTROYED/DEAD assets.';
}

function triggerHeadline(trigger) {
    if (trigger === 'site_exit') return 'SITE EXIT RESTOCK / DECAY';
    if (trigger === 'manual') return 'MANUAL MAP EVOLUTION';
    return 'INTERVAL RESTLESSNESS';
}

function formatDirectInstructionBlock(directInstruction) {
    const text = String(directInstruction || '').trim();
    if (!text) return '';
    return `\n## DIRECT INSTRUCTION (THIS PASS ONLY)\nFollow this user instruction for this evolution pass. It does not override JSON output rules or the durable-only contract.\n${text}\n`;
}

function evolutionDetailPolicy(partyIsHere, onSitePreset) {
    if (!partyIsHere || onSitePreset === 'standard') return '';
    return `## LEVEL OF DETAIL — CURRENT MAP (TACTICAL AND FELT)
The party is inside this map. Outside the frozen player area, make this site feel actively alive at close range. Prefer one or two meaningful, causal developments the party could discover soon: patrol or creature movement, a spreading alarm, pursuit, reinforcement, faction reaction, a newly guarded or breached route, a worsening or subsiding hazard, relocation, or another short-term project. Be bolder and more encounter-rich than an off-site pass while scaling everything to the actual elapsed time.

Do not manufacture arbitrary catastrophe, mutate the frozen area, narrate events the party directly witnessed, or contradict the immediate scene. Map Updater owns observed/current-area events. Your job is durable state just beyond the player bubble whose consequences can become noticeable during continued exploration. Noop remains valid when nothing has a plausible cause, but do not default to quiet merely because the party is nearby.`;
}

function formatRecentStoryBlock(recentStory) {
    return `## RECENT STORY
${recentStory || '(None — lookback is 0 or chat is empty.)'}
This block may be empty. When present, it is global recent play — not pre-filtered to this site. Apply only facts that belong to THIS map: occupants who left, went elsewhere, joined the party away from here, died off-map, or other contradictions with CURRENT MAP. Ignore unrelated events on other maps. Map Updater runs only on the party's current map; Map Evolution runs on every due map and must reconcile stale ACTIVE occupancy when play says someone is gone. Do not restage events in the frozen bubble. When empty, evolve from the map, time window, backlog, threads, and World Reports only.`;
}

export function initialUserPrompt({ site, trigger, worldReports, digest, bubble, currentLocation, partyIsHere, onSitePreset = 'dynamic', timeWindow, backlog, threads, directInstruction = '', recentStory = '' }) {
    const kind = normalizeMapSiteKind(site.document?.kind);
    const bubbleLine = bubble.area
        ? `${bubble.area.id} (${bubble.area.name})${bubble.combatActive ? ' — combat is active' : ''}`
        : '(Party is not inside this site. No freeze.)';
    const reportBlock = formatWorldReportPressures(worldReports);
    const digestBlock = String(digest || '').trim() || '(None yet this period.)';
    const instruction = String(directInstruction || '').trim();
    const detailPolicy = evolutionDetailPolicy(partyIsHere, onSitePreset);
    if (instruction) {
        return `${triggerHeadline(trigger)}
Exact site root: ${site.siteRoot}
Kind: ${kind}

## PLAYER BUBBLE (FROZEN)
${partyIsHere ? bubbleLine : '(Party is not inside this site. No freeze.)'}
Do not MOVE, ADD, SET, or REMOVE assets in the frozen area. Do not SET_CONNECTION or SET_AREA on it.

## CURRENT LOCATION
${currentLocation || 'Unknown'}

## CURRENT MAP
${formatDungeonMapForEvolution(site.document, partyIsHere ? currentLocation : '')}

${formatRecentStoryBlock(recentStory)}
${formatDirectInstructionBlock(instruction)}
Output only the required JSON object. Apply only the direct instruction. Prefer {"noop":true} when the instruction cannot be applied safely.`;
    }
    return `${triggerHeadline(trigger)}
Exact site root: ${site.siteRoot}
Kind: ${kind}
${kindPolicy(kind)}

## EVOLUTION TIME WINDOW (AUTHORITATIVE)
Last Evolved for this site: ${timeWindow.lastEvolved}
Current in-world time: ${timeWindow.currentTime}
Elapsed since Last Evolved: ${timeWindow.elapsed}
Scale both the amount and the breadth of change to this elapsed duration. Minutes: one local reaction can be enough. Hours with several living CREATURE/GROUP assets: several operations in this one transaction when several occupants would plausibly stir; staying put is valid. Do not use a single asset's patrol commute as the entire result. A manual or site-exit trigger does not imply that a full interval has passed. If elapsed time is unknown, do not invent a long unattended period.
${detailPolicy ? `\n${detailPolicy}\n` : '\n'}## ACCUMULATED EVOLUTION BACKLOG (THIS SITE)
${formatEvolutionBacklog(backlog, site.siteRoot)}

Judge the latest interval together with this trajectory. A short latest interval limits what happened during that interval, but it does not erase accumulated quiet time or prior developments. Do not choose noop solely because the latest interval is short. Let repeated quiet checkpoints build enough opportunity for a meaningful change, and let prior commits continue, complicate, culminate, resolve, or reverse rather than mechanically repeating them.

## OPEN CAUSAL THREADS (THIS SITE)
${formatEvolutionThreads(threads || { open: [], entries: [] })}

Continue, complicate, culminate, resolve, or transform these threads when plausible. A DESTROYED/DEAD asset with actor is a killed-by fact you may build on. Do not invent a killer for unknown actors. Mark thread_status resolved when this change ends the plot for that subject — including return to baseline (customary patrol, settled vigil, going home to forage after the disturbance is over). Mark transformed when the plot continues in a new shape. Omitted thread_status defaults to open, so set resolved/transformed explicitly. Do not leave restored routine as a new OPEN thread. Do not leave an open thread hanging while the whole tick is an unrelated singleton MOVE.

## PLAYER BUBBLE (FROZEN)
${partyIsHere ? bubbleLine : '(Party is not inside this site. No freeze.)'}
Do not MOVE, ADD, SET, or REMOVE assets in the frozen area. Do not SET_CONNECTION or SET_AREA on it.

## CURRENT LOCATION
${currentLocation || 'Unknown'}

## CURRENT MAP
${formatDungeonMapForEvolution(site.document, partyIsHere ? currentLocation : '')}

${formatRecentStoryBlock(recentStory)}

## WORLD REPORT PRESSURES
${reportBlock}

These reports are directional prose, not explicit deltas. Decide the best concrete local realization using this map and its current state. A newer pressure may reverse or supersede an older direction while leaving plausible aftermath. If play or the Map Updater already realized a pressure, preserve it and mark that report already_realized_by_play instead of duplicating it.

## PRIOR EVOLUTION THIS PERIOD
${digestBlock}

Output only the required JSON object. Include report_outcomes when World Report pressures are supplied: [{"report_id":"exact supplied id","status":"materialized|already_realized_by_play|considered"}]. Prefer durable change when in-world time has passed, but only if it makes logical and narrative sense for this site. Hours plus several living occupants may yield several operations when several would stir; idle occupants may stay. Use {"noop":true} only when this site would not plausibly stir.`;
}

export function correctionPrompt({ site, trigger, worldReports, digest, bubble, currentLocation, partyIsHere, onSitePreset = 'dynamic', timeWindow, backlog, threads, priorOutput, errors, attempt, directInstruction = '', recentStory = '' }) {
    return `CORRECTION PASS ${attempt}
Your previous map evolution was rejected. Return a complete corrected JSON object, not a patch. Reuse the same operation_id unless the error says to mint a new one.

Requested site: ${site.siteRoot}

VALIDATION ERRORS
${formatFailure(errors)}

Field reminder: Every operation needs cause. DEAD/DESTROYED also needs actor ("party", an asset id, or a short off-map name). Packs are one GROUP with count (2-99), not many singleton CREATUREs. SET_ASSET count for attrition. Hours plus several living groups: several operations when several would stir, not one patrol MOVE as the whole result; occupants may stay put. same-room is not automatically a fight; in-place detail and archetype-fitting projects are valid activity. Return to baseline is thread_status resolved, not a new open thread. MOVE_ASSET uses "to" and optional "from", never "location". SET_AREA geometry_append is an array of strings. ADD_ASSET uses "location" for the destination area.

PREVIOUS OUTPUT
${priorOutput}

${initialUserPrompt({ site, trigger, worldReports, digest, bubble, currentLocation, partyIsHere, onSitePreset, timeWindow, backlog, threads, directInstruction, recentStory })}`;
}

