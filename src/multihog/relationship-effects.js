import { clampRelationshipValue, getNpcRelationshipMax }
    from '../../public/scripts/extensions/multihog/src/state/relationship-math.js';

const normalize = value => String(value || '').replace(/^\[.*?\]\s*/, '').trim().toLowerCase();

/** Interpret only the explicit inline awards requested by the Narrator prompt. */
export function extractNarratorRelationshipCommands(text) {
    return [...String(text || '').matchAll(/\((friendship|affection):\s*([^()\n]+?)\s+([+-]\d+)\s*(?:[—–-]\s*([^()\n]*))?\)/gi)]
        .map(([, field, npc, delta, reason]) => ({ field: field.toLowerCase(), npc: npc.trim(), delta: Number(delta),
            ...(reason?.trim() ? { reason: reason.trim() } : {}) }))
        .filter(command => command.npc && Number.isSafeInteger(command.delta) && command.delta !== 0);
}

/** Resolve against one scoped catalog, never manufacture a relationship key or guess an ambiguous NPC. */
function resolveNpc(query, catalog) {
    const needle = normalize(query);
    const candidates = catalog.filter(entry => /^NPC:/i.test(entry.id) || /^npcs?$/i.test(entry.category));
    const exactId = candidates.find(entry => normalize(entry.id) === needle);
    if (exactId) return { entry: exactId };
    const names = entry => [entry.label, ...(entry.keys || [])].map(normalize).filter(Boolean);
    const exact = candidates.filter(entry => names(entry).includes(needle));
    if (exact.length) return exact.length === 1 ? { entry: exact[0] } : { reason: 'ambiguous' };
    if (needle.length < 3) return { reason: 'unresolved' };
    const ranked = candidates.map(entry => ({ entry, score: Math.min(...names(entry)
        .filter(name => name.length >= 3 && (name.includes(needle) || needle.includes(name)))
        .map(name => Math.abs(name.length - needle.length))) })).filter(item => Number.isFinite(item.score))
        .sort((a, b) => a.score - b.score);
    if (!ranked.length) return { reason: 'unresolved' };
    if (ranked[1]?.score === ranked[0].score) return { reason: 'ambiguous' };
    return { entry: ranked[0].entry };
}

export function buildRelationshipEffects(tracker, commands, catalog, settings, source = 'state_tracker', now = Date.now()) {
    const values = structuredClone(tracker.npcRelationshipValues || {});
    const logs = structuredClone(tracker.npcRelationshipLog || {});
    const max = getNpcRelationshipMax(settings);
    const unresolved = [];
    let applied = 0;
    for (const command of commands) {
        if (!['friendship', 'affection'].includes(command.field) || !Number.isFinite(command.delta)) continue;
        const resolved = resolveNpc(command.npc, catalog);
        if (!resolved.entry) { unresolved.push({ npc: command.npc, reason: resolved.reason }); continue; }
        const id = resolved.entry.id;
        const current = { friendship: 0, affection: 0, ...values[id] };
        current[command.field] = clampRelationshipValue(Number(current[command.field] || 0) + command.delta, max);
        values[id] = current;
        logs[id] = [{ timestamp: now, field: command.field, delta: command.delta,
            newValue: current[command.field], source }, ...(Array.isArray(logs[id]) ? logs[id] : [])].slice(0, 50);
        applied++;
    }
    return { applied, unresolved, operations: applied ? [
        { type: 'set', path: 'npcRelationshipValues', value: values },
        { type: 'set', path: 'npcRelationshipLog', value: logs },
    ] : [] };
}
