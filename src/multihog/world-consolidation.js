import { isWorldReportEntry } from '../../public/scripts/extensions/multihog/src/state/lore-entry-role.js';
import { MultihogStateError } from './errors.js';
import { requestWorldText } from './world-model-request.js';

const allocation = row => Number(row.id.split(':')[1]);

/** Metadata defines reports and summaries; titles and categories are not identities. */
export function rawWorldReports(rows) {
    return rows.filter(row => isWorldReportEntry(row.entry)
        && row.entry.extensions.rpgWorldProgression.consolidated !== true).sort((a, b) => allocation(a) - allocation(b));
}

export function consolidatedWorldScope(scope, ids, survivorId) {
    const replaced = new Set(ids);
    return Object.fromEntries(Object.entries(scope).map(([key, value]) => [key,
        ['activeWorldKeys', 'activeRouterKeys', 'keywordActivatedKeys', 'pinnedRouterKeys'].includes(key)
            ? [...new Set((Array.isArray(value) ? value : []).map(id => replaced.has(id) ? survivorId : id))] : value]));
}

function labelFor(rows) {
    const first = rows[0].entry.extensions.rpgWorldProgression.periodLabel || rows[0].entry.comment || rows[0].id;
    const last = rows.at(-1).entry.extensions.rpgWorldProgression.periodLabel || rows.at(-1).entry.comment || rows.at(-1).id;
    const startDay = String(first).match(/\bDay\s+(\d+)/i)?.[1];
    const endDay = String(last).match(/\bDay\s+(\d+)/i)?.[1];
    return startDay && endDay ? (startDay === endDay ? `Day ${startDay} (Condensed)` : `Days ${startDay}–${endDay}`)
        : `Reports: ${first} → ${last}`;
}

/** Return mutations and a virtual history only. Nothing is written before completion. */
export async function prepareWorldConsolidation({ rows, ids, count, repository, scopeId, provider, job, run, profile, secrets }) {
    const raw = rawWorldReports(rows);
    const selected = ids ? ids.map(id => raw.find(row => row.id === id)) : raw.slice(0, count);
    if (selected.length < 2 || selected.some(row => !row)) throw new MultihogStateError(
        'At least two unchanged raw reports in this campaign are required.', 'WORLD_CONSOLIDATION_TARGETS_CHANGED', 409);
    for (const row of selected) {
        if (row.hasMap || (row.fields && row.fields.length > 0) || /\[\/?(?:MAP|CORE)\]/i.test(row.entry.content || '')) throw new MultihogStateError(
            'Consolidation cannot remove protected identity or objective map data.', 'WORLD_CONSOLIDATION_PROTECTED_CONTENT', 409);
        const owned = repository.database.prepare(`SELECT count(*) AS scopes,
            sum(CASE WHEN scope_id = ? THEN 1 ELSE 0 END) AS owned FROM scope_books
            WHERE lorebook_id = (SELECT lorebook_id FROM entries WHERE public_id = ?)`).get(scopeId, row.id);
        if (Number(owned.scopes) !== 1 || Number(owned.owned) !== 1) throw new MultihogStateError(
            'Consolidation cannot change foreign or shared report books.', 'WORLD_REPORT_SCOPE_CONFLICT', 409);
    }
    const periodLabel = labelFor(selected);
    const content = await requestWorldText({ provider, job, run, profile, secrets, purpose: 'world-consolidation',
        errorPrefix: 'WORLD_CONSOLIDATION', messages: [
            { role: 'system', content: `You are the World Archivist. Compress existing macro reports; do not simulate new developments.
Preserve every unique location, institutional, civic, economic, environmental and causal fact, including reversals and temporal context. Remove only genuine repetition. Never invent or advance named individuals.
Begin with [${periodLabel}]. Target 40–60% of the combined original token count. Use dense prose or tight bullets, with no other headers, tags, preamble or meta-commentary.` },
            { role: 'user', content: `Compress these ${selected.length} reports for ${periodLabel}:\n\n${selected.map(row =>
                `### ${row.entry.comment || row.id}\n${row.entry.content || ''}`).join('\n\n')}` },
        ] });
    const survivor = selected[0], affectedIds = selected.map(row => row.id), deletedIds = affectedIds.slice(1);
    const metadata = { ...survivor.entry.extensions.rpgWorldProgression, consolidated: true, periodLabel,
        periodStart: selected[0].entry.extensions.rpgWorldProgression.periodLabel || selected[0].entry.comment,
        periodEnd: selected.at(-1).entry.extensions.rpgWorldProgression.periodLabel || selected.at(-1).entry.comment,
        sourceIds: affectedIds, selectedLocations: [...new Set(selected.flatMap(row =>
            Array.isArray(row.entry.extensions.rpgWorldProgression.selectedLocations)
                ? row.entry.extensions.rpgWorldProgression.selectedLocations.filter(value => typeof value === 'string') : []))] };
    const entry = { ...survivor.entry, comment: periodLabel, content, extensions: { ...survivor.entry.extensions, rpgWorldProgression: metadata } };
    return { periodLabel, count: selected.length, survivorId: survivor.id, affectedIds, deletedIds,
        operations: [
            { op: 'consolidate', survivorId: survivor.id, targetIds: deletedIds, content },
            { op: 'patch', id: survivor.id, label: periodLabel, extensions: { rpgWorldProgression: metadata } },
        ],
        rows: rows.filter(row => !deletedIds.includes(row.id)).map(row => row.id === survivor.id ? { ...row, entry } : row),
    };
}
