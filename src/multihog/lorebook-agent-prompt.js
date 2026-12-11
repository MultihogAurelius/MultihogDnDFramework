import { expandLorebookPromptTemplate, upgradeLegacyLorebookAgentPrompt }
    from '../../public/scripts/extensions/multihog/src/state/lorebook-prompt-templates.js';
import { adjustPromptTimestamps, extractPartyBlock } from '../../public/scripts/extensions/multihog/src/state/router-utils.js';
import { resolveAutoPassRestriction, resolveCombatProfileGuidance, resolveExistingNpcNudge, resolveRelSection }
    from '../../public/scripts/extensions/multihog/src/state/lorebook-runtime-fragments.js';
import { eligibleLorebookCoreFields } from './lorebook-core-updates.js';
import { resolveLoreCategoryInstruction } from '../../public/scripts/multihog/npc-card-preferences.js';

/** Compose from the queued configuration and inspected campaign, never the visible browser chat. */
export function composeLorebookAgentPrompt({ settings, manual, categories, npcBook, locationBook }) {
    const memo = String(settings.currentMemo || '');
    const combat = memo.match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i)?.[0] || '';
    const party = extractPartyBlock(memo) || '';
    const fields = eligibleLorebookCoreFields(settings, manual).join(', ');
    const categoryInstructions = [
        ...Object.values(settings.routerModules || {}), ...(settings.routerCustomTags || []),
    ].filter(module => module?.enabled !== false && categories.includes(String(module?.tag || '').toUpperCase()))
        .map(module => `- ${String(module.tag).toUpperCase()}: ${resolveLoreCategoryInstruction(module.tag, settings, module.instruction, true)}`).join('\n');
    const values = {
        campaignRoot: settings.routerCampaignPrefix || 'Campaign',
        campaignNpcBook: npcBook,
        campaignLocBook: locationBook,
        maxActivations: Math.max(1, Number(settings.routerMaxActivations) || 12),
        eligibleCoreFields: fields,
        autoPassRestriction: resolveAutoPassRestriction(settings, manual, fields),
        existingNpcNudge: resolveExistingNpcNudge(settings),
        fieldInstructions: categoryInstructions,
        combatProfileGuidance: resolveCombatProfileGuidance(settings, Boolean(combat || party), 'agent'),
        relSection: resolveRelSection(settings, 'agent'),
        pcAppearanceGuidance: 'The linked player card uses only id "PC" for appearance/equipment. Never create a PC lore entry.',
    };
    const expand = template => upgradeLegacyLorebookAgentPrompt(adjustPromptTimestamps(expandLorebookPromptTemplate(template, values), settings));
    const system = [
        expand(settings.routerSystemPromptTemplate || 'You are the Lorebook Agent.'),
        expand(settings.routerAgentSharedContextTemplate || ''),
        `## FIRST-PARTY TOOL CONTRACT (takes precedence over template and category instructions)
ACTIVE MEMORY and ARCHIVE INDEX together are the complete entity catalog. Never search to establish existence.
Use only immutable compact IDs from that catalog for existing entries; names and aliases are not tool IDs.
New records receive IDs from the server and activate automatically. Omit new records from activate.
The linked player card accepts exactly "PC" for appearance/equipment, never a name or macro.
Initial relationship rel items address a record in this same commit: "$record:0", "$record:1", etc. Never use an existing NPC ID here.
Generic rewrite/consolidation cannot change CORE or MAP; use explicit eligible core-field tools instead.
When a LOC record sets parentId, use only its local name in label. The parent supplies the rest of the path.
Only LOC records can set parentId. Omit it for root locations and all other categories. Reference a parent from the catalog or an earlier LOC in the same commit using $record:N.
Submit each new entity once. Every record must include nonempty fields or chronicle content in the actual tool arguments.
For new records, put lasting identity in record.fields and chronicle text in record.content. NPCs use their configured field names, and locations and factions use fields.Overview. Never use legacy CORE or MAP block delimiters in tool arguments. Append accepts narrative only. Consolidation requires distinct targets, cannot remove a mapped entry, and cannot discard a different CORE identity.
Call commit exactly once when finished, as the sole action of its round. Empty commit {} is a valid no-change result.
Native tools are preferred. Text-only output must use Action: toolname({"arg":"value"}).
## AVAILABLE RECORD CATEGORIES
${categories.join(', ') || 'None. Do not create entries.'}`,
    ].filter(Boolean).join('\n\n');
    return { system, mechanicalContext: [
        combat && `## ACTIVE COMBAT STATE\n${combat}`,
        party && `## PARTY MECHANICAL STATE\n${party}`,
    ].filter(Boolean).join('\n\n'), maxActivations: values.maxActivations };
}
