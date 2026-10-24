/**
 * quests.js — Multihog D&D Framework
 * Pure quest display and deadline calculations; no browser state authority.
 */

import { parseInWorldTime, questHasEffectiveDeadline, isEmergentQuest } from './memo-processor.js';

// ── Time & Math ──────────────────────────────────────────────────────────────

// parseInWorldTime moved to memo-processor.js

/**
 * Computes NPC mood from -1.0 (very pleased) to 1.0+ (very frustrated).
 * Formula: (elapsed/window)^(1/coeff) * 2 - 1
 *
 * At t=0 (quest accepted): always -1  (NPC is pleased you took it)
 * At t=deadline: always 0 (Neutral)
 * Beyond deadline: >0, unbounded (NPC grows increasingly angry)
 *
 * Low coeff (0.4, patient): stays pleased longer, gets mad slowly after deadline.
 * High coeff (3.0, volatile): becomes neutral faster, gets mad quickly after deadline.
 *
 * @param {object} quest
 * @param {string} currentTime
 * @returns {number} Mood value from -1 (pleased) upward (unbounded)
 */
export function computeFrustration(quest, currentTime) {
    if (isEmergentQuest(quest)) return null;
    if (quest.status !== 'active' && quest.status !== 'past deadline') return null;
    if (!questHasEffectiveDeadline(quest)) return null;

    const accepted = parseInWorldTime(quest.accepted_time);
    const current  = parseInWorldTime(currentTime);
    if (!accepted || !current) return null;

    const elapsed = current - accepted;
    if (elapsed <= 0) return -1; // Just accepted — NPC is optimistic

    const coeff = Math.max(0.1, quest.frustration_coefficient ?? 1.0);
    const deadline = parseInWorldTime(quest.deadline_time);
    const window   = deadline - accepted;
    if (window <= 0) return null;

    const ratio = elapsed / window;
    
    if (ratio <= 1.0) {
        // Before or at deadline: -1 (Very Pleased) to 0 (Neutral)
        return Math.pow(ratio, 1 / coeff) - 1;
    } else {
        // After deadline: 0 (Neutral) scaling upwards
        return (ratio - 1) * coeff;
    }
}


/**
 * Generates the plain-text block injected into the narrative model context.
 * Only includes active (and past-deadline) quests.
 */
export function renderQuestsAsPlainText(quests, currentTime, { questsDeadlines = false, questsFrustration = false } = {}) {
    if (!quests || !quests.length) return "";
    
    const showDeadlines = !!questsDeadlines;
    const showFrustration = !!questsFrustration;

    const relevantQuests = quests.filter(q => q.status === 'active' || q.status === 'past deadline');
    if (relevantQuests.length === 0) return "";
    
    let text = "### ACTIVE QUESTS\n";
    for (const q of relevantQuests) {
        text += `- **${q.title}** (Given by ${q.giver_name} at ${q.giver_location})\n`;

        // Deadline always; NPC mood / frustration only for quests someone expects completed
        if (questHasEffectiveDeadline(q)) {
            let moodInfo = '';
            if (!isEmergentQuest(q)) {
                const frust = computeFrustration(q, currentTime);
                let moodLabel;
                if (frust != null && showFrustration) {
                    if (frust <= -0.5)      moodLabel = 'Very Pleased — NPC is optimistic you will make it';
                    else if (frust <= -0.1) moodLabel = 'Pleased — on schedule';
                    else if (frust <=  0.1) moodLabel = 'Neutral — at deadline';
                    else if (frust <=  0.5) moodLabel = 'Mildly Frustrated — deadline missed';
                    else if (frust <=  1.0) moodLabel = 'Frustrated — deadline missed';
                    else if (frust <=  1.5) moodLabel = 'Very Frustrated — deadline passed long ago';
                    else                    moodLabel = 'Furious — NPC may withdraw the quest entirely';
                } else if (frust != null && showDeadlines) {
                    if (frust <= 0)        moodLabel = 'Ahead of Schedule';
                    else if (frust <= 0.5) moodLabel = 'On Time';
                    else if (frust <= 1.0) moodLabel = 'Near Deadline';
                    else                   moodLabel = 'Overdue';
                }
                if (moodLabel) moodInfo = ` — ${moodLabel}`;
            }
            text += `  Deadline: ${q.deadline_time}${moodInfo}\n`;
        }

        for (const obj of q.objectives) {
            if (obj.status === 'completed') continue;
            const progress = (typeof obj.progress === 'number' && typeof obj.total === 'number')
                ? ` [${obj.progress}/${obj.total}]` : '';
            const optional = obj.required ? '' : ' (Optional)';
            const done = obj.status === 'completed';
            text += `  - [${done ? 'x' : ' '}] ${obj.text}${progress}${optional}\n`;
        }

        if (q.rewards && q.rewards.length) {
            text += `  Rewards: ${q.rewards.join(', ')}\n`;
        }
    }
    return text + "\n";
}
