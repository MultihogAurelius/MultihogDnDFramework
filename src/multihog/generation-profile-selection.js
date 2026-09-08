export const GENERATION_AGENT_KINDS = Object.freeze([
    'state-tracker',
    'lorebook-agent',
    'map-architect',
    'map-updater',
    'map-evolution',
    'world-progression',
]);

const AGENT_KIND_SET = new Set(GENERATION_AGENT_KINDS);

function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function isGenerationAgentKind(value) {
    return AGENT_KIND_SET.has(String(value || ''));
}

/** Resolve the immutable provider snapshot owned by one run/job. */
export function generationProfileFor(run, kind) {
    const narrator = asObject(run?.profile);
    const agent = asObject(asObject(narrator.agentProfiles)[String(kind || '')]);
    return agent.provider ? agent : narrator;
}
