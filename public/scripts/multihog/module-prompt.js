import { DEFAULT_STOCK_PROMPTS, resolveTimePromptKey } from '../extensions/multihog/constants.js';

const DEFEATED_COMBATANTS_PROMPT_RULE = '- DEFEATED COMBATANTS: Mark defeated enemies as Status: Defeated. Do not omit them from the memo.';
const COMBAT_SIDES_PROMPT_RULE = '- COMBAT SIDES: Group combatants under ENEMIES: and NON-PARTY ALLIES: headers, with enemies first. NON-PARTY ALLIES are allied combatants who are NOT listed in [PARTY]. Never put any [PARTY] member in [COMBAT]. Include both headers when non-party allies are present; otherwise include ENEMIES: only.';

export function buildModulesInstructionText(settings) {
    let modulesText = "";
    const promptsMap = settings.stockPrompts || DEFAULT_STOCK_PROMPTS;

    modulesText += "### CORE MODULES\n";
    for (const [key, prompt] of Object.entries(promptsMap)) {
        // Never emit helper prompts as their own modules
        if (key === 'time_24h' || key === 'time_ddmmyy' || key === 'time_ddmmyy_24h') continue;

        if (key === 'quests' && settings.syspromptModules?.quests === false) continue;
        if (settings.modules[key]) {
            let p = prompt;

            // ── Dynamic prompt customization for Quests ──────────────────────
            if (key === 'quests') {
                const isDeadlines = !!settings.syspromptModules?.questsDeadlines;
                const isFrustration = !!settings.syspromptModules?.questsFrustration;
                if (settings.useDdMmYyFormat) {
                    p = p
                        .replace(/Day 1/g, '01/01/2026')
                        .replace(/Day 4/g, '04/01/2026')
                        .replace(/Day N/g, 'DD/MM/YYYY');
                }
                if (!isDeadlines) p = p.replace(/\n\s*DEADLINE:.*?\n/g, '\n');
                if (!isFrustration) {
                    p = p.replace(/\n\s*FRUSTRATION_COEFF:.*?\n/g, '\n');
                    p = p.replace(/\n- On quest creation, set FRUSTRATION_COEFF.*\n/g, '\n');
                    p = p.replace(/\n- For NPC-given quests only[^\n]*\n/g, '\n');
                    p = p.replace(/\n- Omit FRUSTRATION_COEFF for emergent\/self-imposed quests[^\n]*\n/g, '\n');
                    p = p.replace(/\n- For emergent\/self-imposed quests: set TYPE: emergent, use GIVER: Self @ —, and omit FRUSTRATION_COEFF entirely \(no NPC expects completion\)\.\n/g, '\n- For emergent/self-imposed quests: set TYPE: emergent and use GIVER: Self @ —.\n');
                }
            }

            // ── Dynamic prompt swap for Time Module ─────────────────────────
            if (key === 'time') {
                const timeKey = resolveTimePromptKey(settings);
                if (timeKey !== 'time') {
                    p = promptsMap[timeKey] || DEFAULT_STOCK_PROMPTS[timeKey];
                }
            }

            // This is a state-transport invariant, not theme text. Keep it active
            // for legacy and customized COMBAT prompts without modifying the saved prompt.
            if (key === 'combat' && !/\bDEFEATED COMBATANTS\s*:/i.test(p)) {
                p = `${p}\n${DEFEATED_COMBATANTS_PROMPT_RULE}`;
            }
            if (key === 'combat' && !/\bNON-PARTY\s+ALLIES\b/i.test(p)) {
                p = `${p}\n${COMBAT_SIDES_PROMPT_RULE}`;
            }

            modulesText += `- [${key.toUpperCase()}]: ${p}\n`;
        }
    }

    // Only inject timing anchor on first turn of new campaign (before [TIME] block exists in memo).
    // Once the State Tracker has written the initial [TIME] block, it manages time itself.
    if (settings.initialDate && !settings.currentMemo?.match(/\[TIME\]/i)) {
        modulesText += `\n### CAMPAIGN TIMING RULES\n- The campaign starting date is ${settings.initialDate}. Ensure the very first [TIME] block and all early timeline entries align with this starting anchor.\n`;
    }

    const enabledCustomFields = (settings.customFields || []).filter(f => f.enabled && f.tag);
    if (enabledCustomFields.length > 0) {
        modulesText += "\n### CUSTOM MODULES\n";
        enabledCustomFields.forEach(f => {
            const instruction = buildModuleFormatInstruction(f);
            if (instruction) {
                modulesText += `- [${f.tag.toUpperCase()}]: ${instruction}\n`;
            }
        });
    }
    return modulesText.trim();
}

export function buildModuleFormatInstruction(field) {
    return field.prompt || '';
}


