import { LORE_SCOPE_STATE_KEYS } from '../../public/scripts/multihog/schema-registry.js';

const ID = /^[A-Z][A-Z0-9_]{0,31}:[1-9]\d*$/;

export function sanitizeScopeState(state) {
    const source = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
    const clean = {};
    for (const key of LORE_SCOPE_STATE_KEYS) {
        if (!Object.hasOwn(source, key)) continue;
        if (key === 'campaignBooks') {
            clean[key] = [...new Set((Array.isArray(source[key]) ? source[key] : [])
                .map(value => String(value || '').trim().slice(0, 255)).filter(Boolean))].slice(0, 1024);
        } else if (key === 'routerLog') {
            clean[key] = structuredClone(Array.isArray(source[key]) ? source[key].slice(0, 250) : []);
            while (clean[key].length && Buffer.byteLength(JSON.stringify(clean[key])) > 1024 * 1024) clean[key].pop();
        } else {
            clean[key] = [...new Set((Array.isArray(source[key]) ? source[key] : [])
                .map(value => String(value || '').trim()).filter(value => ID.test(value)))];
        }
    }
    return clean;
}

/** Caller owns BEGIN IMMEDIATE, revision validation, effects, lifecycle and acknowledgement. */
export function writeScopeStateWithinTransaction(database, scopeId, state, now) {
    database.prepare(`INSERT INTO scope_state(scope_id, state_json, revision, updated_at)
        VALUES (?, ?, 1, ?) ON CONFLICT(scope_id) DO UPDATE SET state_json = excluded.state_json,
        revision = scope_state.revision + 1, updated_at = excluded.updated_at`)
        .run(scopeId, JSON.stringify(sanitizeScopeState(state)), now);
}
