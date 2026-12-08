import { prepareLorebookRewrite, validateLorebookConsolidation } from './lorebook-mutation-policy.js';
import { MultihogStateError } from './errors.js';
import { lorebookVisibleContent } from './lorebook-agent-context.js';

/** Candidate metadata is bounded; private MAP payload never contributes to the cleanup threshold. */
export function selectLorebookCleanupCandidates(rows, settings, entryIds = null) {
    const eligible = new Set(rows.map(row => row.id));
    if (entryIds?.some(id => !eligible.has(id))) {
        throw new MultihogStateError('Cleanup targets must be eligible entries in this campaign.', 'LORE_SCOPE_CONFLICT', 409);
    }
    const threshold = Math.max(1, Number(settings.routerCleanupTokenThreshold) || 300);
    const selected = rows.filter(row => entryIds ? entryIds.includes(row.id)
        : settings.routerCleanupUseThreshold === false || Math.ceil(lorebookVisibleContent(row.content, row.fields).length / 4) >= threshold);
    if (selected.length > 256) {
        throw new MultihogStateError('Select at most 256 entries for cleanup.', 'AGENT_PLAN_TOO_LARGE', 413);
    }
    return selected.map(({ id, revision }) => ({ id, revision }));
}

export const LOREBOOK_CLEANUP_INSTRUCTIONS = `## CLEANUP-ONLY PASS
Compress the selected entries without losing unique facts. Prefer 30–60% of the original length, but preserve facts over size.
Read every entry with read_entry before modifying it. Use rewrite in place, or consolidate true duplicates of the same entity and category.
Distinct chronological events are NOT duplicates. Preserve significant dated changes and at least one original in-world time anchor when present.
CORE and MAP are protected verbatim. Never consolidate away a mapped entry or discard a different identity block.
Only rewrite and consolidate are permitted. No record, activation, deletion, rename, core, appearance, equipment or relationship changes.
Call commit once with all changes; commit({}) is valid when no changes are warranted.`;

/** Validate against bodies inspected by this pass; return operations without mutating any store. */
export function prepareLorebookCleanup({ args, candidates, catalog, lore, readIds }) {
    const invalid = message => { throw new MultihogStateError(message, 'LOREBOOK_AGENT_INVALID_ACTION', 502); };
    if (Object.keys(args).some(key => !['rewrite', 'consolidate'].includes(key))) invalid('Cleanup permits only rewrite and consolidate.');
    const allowed = new Set(candidates.map(row => row.id));
    const used = new Set();
    const inspect = id => {
        if (!allowed.has(id) || !readIds.has(id) || used.has(id)) invalid('Cleanup requires distinct, selected, explicitly read compact IDs.');
        const row = catalog.find(row => row.id === id);
        if (!row) invalid('A cleanup entry is no longer scoped to this campaign.');
        used.add(id);
        const read = lore.readEntries([id])[0];
        return { ...row, content: read?.entry?.content || '', fields: read?.fields || [], hasMap: Boolean(read?.hasMap) };
    };
    const anchored = (rows, content) => {
        const anchors = rows.flatMap(row => row.content.match(/\[(?:Day\s+\d+|\d{1,2}\/\d{1,2}\/\d{2,4})[^\]\n]*\]/gi) || []);
        if (anchors.length && !anchors.some(anchor => content.includes(anchor))) invalid('Cleanup must retain an original in-world time anchor.');
        if (!content.trim()) invalid('Cleanup cannot erase an entry.');
        return content;
    };
    const operations = [];
    for (const item of args.rewrite || []) {
        if (!item.content.trim()) invalid('Cleanup cannot erase an entry.');
        const row = inspect(item.id);
        const content = prepareLorebookRewrite(row.content, item.content);
        operations.push({ op: 'replace', id: row.id, content: anchored([row], content) });
    }
    for (const item of args.consolidate || []) {
        if (!item.content.trim()) invalid('Cleanup cannot erase an entry.');
        if (!item.targets.length || item.targets.includes(item.survivor) || new Set(item.targets).size !== item.targets.length) {
            invalid('Cleanup consolidation needs distinct targets and a separate survivor.');
        }
        const survivor = inspect(item.survivor);
        const targets = item.targets.map(inspect);
        for (const target of targets) {
            if (target.category !== survivor.category) invalid('Cleanup cannot consolidate categories.');
        }
        validateLorebookConsolidation(survivor.content, targets.map(row => row.content));
        if (targets.some(target => target.hasMap)) invalid('Cleanup consolidation cannot remove a mapped entry.');
        const survivorFields = new Set((survivor.fields || []).map(item => `${String(item.key).toLowerCase()}=${item.value}`));
        for (const target of targets) {
            if ((target.fields || []).some(item => !survivorFields.has(`${String(item.key).toLowerCase()}=${item.value}`))) {
                invalid('Cleanup consolidation cannot discard protected identity fields.');
            }
        }
        const content = prepareLorebookRewrite(survivor.content, item.content);
        operations.push({ op: 'consolidate', survivorId: survivor.id, targetIds: targets.map(row => row.id),
            content: anchored([survivor, ...targets], content) });
    }
    return operations;
}
