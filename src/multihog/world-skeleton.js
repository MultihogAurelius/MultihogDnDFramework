import { ChatStateError } from '../chat-state/errors.js';
import { MultihogStateError } from './errors.js';
import { generationSettings } from './generation-settings.js';
import { requestWorldText } from './world-model-request.js';
import { parseSkeletonOutput } from './world-skeleton-parser.js';
import { isSkeletonEntry } from '../../public/scripts/extensions/multihog/src/state/lore-entry-role.js';
import { lorebookVisibleContent } from './lorebook-agent-context.js';
import { scopedSkeletonSourceBooks } from './skeleton-source-preferences.js';

export function composeWorldSkeletonPlan(database, chatId, intent) {
    const config = database.prepare(`SELECT payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'campaign-config'`).get(chatId);
    const scopeId = String((config ? JSON.parse(config.payload).lorebookScopeId : '') || chatId);
    const books = database.prepare(`SELECT b.id, b.name, b.revision FROM lorebooks b
        JOIN scope_books s ON s.lorebook_id = b.id WHERE s.scope_id = ? ORDER BY b.id`).all(scopeId);
    if (books.length > 64) throw new ChatStateError('Skeleton scope exceeds the inspected-book limit.', 'WORLD_SKELETON_CONTEXT_TOO_LARGE', 413);
    return { ...intent, scopeId,
        mapRevision: Number(database.prepare(`SELECT revision FROM multihog_components
            WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'map'`).get(chatId)?.revision || 0),
        scopeRevision: Number(database.prepare('SELECT revision FROM scope_state WHERE scope_id = ?').get(scopeId)?.revision || 0),
        bookRevisions: Object.fromEntries(books.map(row => [row.name, Number(row.revision)])), bookIds: books.map(row => Number(row.id)) };
}

export function formatSkeletonSource(rows, { lorebookOnly = false } = {}) {
    const groups = new Map();
    for (const row of rows) {
        if (isSkeletonEntry(row.entry)) continue;
        const content = lorebookVisibleContent(row.entry.content, row.fields);
        if (!content) continue;
        const items = groups.get(row.book) || [];
        items.push(`#### ${row.entry.comment || row.id}\n${content}`); groups.set(row.book, items);
    }
    if (!groups.size) return '';
    const rule = lorebookOnly
        ? 'Create entries only for factions, locations, and conflicts explicitly mentioned in this material. Do not invent, infer, or extrapolate additional premises. Ignore the requested category counts and output the eligible macro premises established by the source material.'
        : 'Ground the generated factions, locations, and conflicts in it; preserve its facts and tone, and do not contradict it. You may derive macro premises from the material or create compatible additions.';
    return `## EXISTING LOREBOOK SOURCE MATERIAL\nTreat the following material as established world canon. ${rule} Named individuals remain source constraints and must never become skeleton entries.\n\n${[...groups].map(([book, items]) => `### LOREBOOK: ${book}\n${items.join('\n\n')}`).join('\n\n')}`;
}

export async function executeWorldSkeleton({ repository, lore, job, run, provider, profile, secrets }) {
    const plan = run.promptSnapshot.manualWorld, scopeId = plan.scopeId;
    if (!lore) throw new MultihogStateError('Lore repository is unavailable.', 'LOREBOOK_REPOSITORY_UNAVAILABLE', 503);
    const map = repository.getComponent('campaign', run.chatId, 'map');
    const settings = generationSettings(repository, run, ['map']);
    const scope = lore.getScopeState(scopeId);
    const bookIds = repository.database.prepare('SELECT lorebook_id FROM scope_books WHERE scope_id = ? ORDER BY lorebook_id')
        .all(scopeId).map(row => Number(row.lorebook_id));
    if (map.revision !== plan.mapRevision || scope.revision !== plan.scopeRevision
        || String(settings.lorebookScopeId || run.chatId) !== scopeId
        || JSON.stringify(bookIds) !== JSON.stringify(plan.bookIds)
        || Object.entries(plan.bookRevisions).some(([name, revision]) => lore.getBookRevision(name) !== revision)) {
        throw new MultihogStateError('Skeleton inputs changed after queueing.', 'REVISION_CONFLICT', 409);
    }
    const rows = lore.readEntries(lore.catalog({ scopeId }).map(row => row.id));
    const seeds = rows.filter(row => isSkeletonEntry(row.entry)).sort((a, b) => Number(a.id.split(':')[1]) - Number(b.id.split(':')[1]));
    const preferred = `${settings.routerCampaignPrefix || 'Campaign'}_Skeleton`;
    const book = seeds[0]?.book || (lore.getBookRevision(preferred) ? `${preferred} (${scopeId})` : preferred);
    const target = repository.database.prepare(`SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE`).get(book);
    if (!seeds.length && target) throw new MultihogStateError('A new Skeleton cannot adopt an unrelated book.', 'WORLD_SKELETON_DESTINATION_CONFLICT', 409);
    const writtenBooks = new Set([book, ...(plan.append ? [] : seeds.map(row => row.book))]);
    for (const name of writtenBooks) {
        const links = repository.database.prepare(`SELECT count(*) AS n, sum(CASE WHEN scope_id = ? THEN 1 ELSE 0 END) AS owned
            FROM scope_books WHERE lorebook_id = (SELECT id FROM lorebooks WHERE name = ? COLLATE NOCASE)`).get(scopeId, name);
        if (lore.getBookRevision(name) && (Number(links.n) !== 1 || Number(links.owned) !== 1)) {
            throw new MultihogStateError('Skeleton cannot modify shared or foreign books.', 'WORLD_REPORT_SCOPE_CONFLICT', 409);
        }
    }
    if (!plan.append && seeds.some(row => row.hasMap || (row.fields && row.fields.length > 0) || /\[\/?(?:CORE|MAP)\]/i.test(row.entry.content))) throw new MultihogStateError(
        'Replacing seeds cannot delete protected identity or map data.', 'WORLD_SKELETON_PROTECTED_CONTENT', 409);
    const selectedIds = settings.worldProgressionSkeletonLorebookFilter ?? [];
    const sourceBooks = scopedSkeletonSourceBooks(repository.database, scopeId);
    if (settings.worldProgressionSkeletonUseLorebooks && (!Array.isArray(selectedIds)
        || selectedIds.some(id => !Number.isSafeInteger(id) || !sourceBooks.some(book => book.id === id))
        || new Set(selectedIds).size !== selectedIds.length)) {
        throw new MultihogStateError('A selected source book is missing or outside this campaign.', 'WORLD_SKELETON_SOURCE_CONFLICT', 409);
    }
    const selectedNames = Array.isArray(selectedIds) ? sourceBooks.filter(book => selectedIds.includes(book.id)).map(book => book.name) : [];
    const source = settings.worldProgressionSkeletonUseLorebooks
        ? formatSkeletonSource(rows.filter(row => !selectedNames.length || selectedNames.includes(row.book)),
            { lorebookOnly: settings.worldProgressionSkeletonLorebookOnly }) : '';
    if (settings.worldProgressionSkeletonLorebookOnly && (!settings.worldProgressionSkeletonUseLorebooks || !source)) {
        throw new MultihogStateError('Lorebook-only mode requires usable scoped canon.', 'WORLD_SKELETON_SOURCE_REQUIRED', 409);
    }
    const existing = plan.append && settings.worldProgressionSkeletonUseExisting
        ? seeds.map(row => `### ${row.entry.comment}\n${lorebookVisibleContent(row.entry.content, row.fields).replace(/^\[Day 0 Baseline\]\n?/i, '')}`).join('\n\n') : '';
    const atmosphere = String(settings.worldProgressionSkeletonAtmosphereSummary || '').trim();
    if (!atmosphere && !source && !existing) throw new MultihogStateError('Skeleton requires a committed source or existing premises.', 'WORLD_SKELETON_SOURCE_REQUIRED', 409);
    let system = String(settings.worldProgressionSkeletonSystemPrompt || '');
    for (const [placeholder, field, fallback] of [['factionCount', 'worldProgressionSkeletonFactions', 4],
        ['locationCount', 'worldProgressionSkeletonLocations', 4], ['conflictCount', 'worldProgressionSkeletonConflicts', 3]]) {
        const count = settings[field] ?? fallback;
        if (!Number.isSafeInteger(count) || count < 0 || count > 128) throw new MultihogStateError('Skeleton category counts must be bounded integers.', 'WORLD_SKELETON_COUNTS_INVALID', 400);
        system = system.replaceAll(`{${placeholder}}`, String(count));
    }
    system += `\n\n## MACRO-ONLY SKELETON CONTRACT (AUTHORITATIVE)
- The World Skeleton contains only FACTIONS, LOCATIONS, and CONFLICTS/EVENTS.
- Never create an NPC/NPCS section or a named-individual skeleton entry.
- Named individuals in source material are canon constraints only. Do not extract, duplicate, or transform them into skeleton entries.
- World Progression advances locations and wider currents; ordinary NPC lore is created by the GM and Lorebook Agent when an individual becomes real in play.`;
    if (settings.worldProgressionSkeletonLorebookOnly) system += `\n\n## LOREBOOK-ONLY MODE — OVERRIDES EXACT COUNTS
Only output factions, locations, and conflicts explicitly mentioned in the supplied lorebook source material. Do not invent, infer, or extrapolate premises. Ignore the requested category counts; output the eligible macro premises established by the source material, and omit an empty category section. Never output named individuals.`;
    const output = await requestWorldText({ provider, job, run, profile, secrets,
        purpose: 'world-skeleton', errorPrefix: 'WORLD_SKELETON', messages: [{ role: 'system', content: system },
            { role: 'user', content: `## SKELETON SOURCE\n${atmosphere || '(Use the other supplied source material.)'}\n\n${source}\n\n${existing ? `## EXISTING SKELETON PREMISES\nAvoid duplicating these. Build on them with unique macro premises:\n${existing}\n\n` : ''}Generate ${plan.append ? 'additional' : 'the'} world skeleton premises now.` }] });
    const records = parseSkeletonOutput(output);
    if (!records.length || records.length > 384 || records.some(row => row.label.length > 1024)) throw new MultihogStateError(
        'Skeleton output contains no usable bounded macro premises.', 'WORLD_SKELETON_INVALID_OUTPUT', 502);
    const removed = new Set(plan.append ? [] : seeds.map(row => row.id));
    const operations = [...removed].map(id => ({ op: 'delete', id }));
    for (const row of records) operations.push({ op: 'create', book, category: row.category, entry: {
        comment: `${{ FAC: 'FACTION', LOC: 'LOCATION', EVENT: 'CONFLICT' }[row.category]}: ${row.label}`,
        content: `[Day 0 Baseline]\n${row.content}`, key: [], keysecondary: [], constant: false,
        disable: true, addMemo: true, order: 100, position: 0, extensions: { rpgCategory: row.category, rpgSkeleton: true },
    } });
    const scopeState = { ...scope.value };
    for (const key of ['activeWorldKeys', 'activeRouterKeys', 'keywordActivatedKeys', 'pinnedRouterKeys']) {
        if (Array.isArray(scopeState[key])) scopeState[key] = scopeState[key].filter(id => !removed.has(id));
    }
    return repository.completeJob({ jobId: job.id, leaseToken: job.leaseToken,
        componentChecks: [{ component: 'map', expectedRevision: map.revision }],
        loreChecks: { expectedScopeRevision: scope.revision, expectedBookRevisions: plan.bookRevisions, expectedScopeBookIds: plan.bookIds },
        loreWrite: { expectedScopeRevision: scope.revision, expectedBookRevisions: { ...plan.bookRevisions, [book]: target ? lore.getBookRevision(book) : 0 },
            operations, scopeState }, loreRepository: lore,
        output: { ok: true, mode: 'skeleton', append: plan.append, count: records.length, removedIds: [...removed], book } });
}
