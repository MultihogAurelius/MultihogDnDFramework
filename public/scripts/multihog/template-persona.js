/** Portable configuration templates refer to the persona symbol, not a current display name. */
export function normalizeTemplatePersona(text, names = []) {
    const candidates = [...new Set(names.map(name => name.trim()).filter(name => name.length >= 2))]
        .sort((a, b) => b.length - a.length);
    if (!candidates.length) return text;
    const escaped = candidates.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // One pass prevents a replacement from matching another name or a macro we just inserted.
    const pattern = new RegExp(`\\{\\{[^{}]*\\}\\}|(?<![\\p{L}\\p{N}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}_])`, 'gu');
    return String(text).replace(pattern, match => match.startsWith('{{') ? match : '{{user}}');
}

/** Preserve JSON keys and types; normalize only string values in structured template output. */
export function normalizeTemplateOutput(text, names = []) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return normalizeTemplatePersona(text, names); }
    const visit = value => {
        if (typeof value === 'string') return normalizeTemplatePersona(value, names);
        if (Array.isArray(value)) return value.map(visit);
        if (value && typeof value === 'object') return Object.fromEntries(
            Object.entries(value).map(([key, child]) => [key, visit(child)]));
        return value;
    };
    return JSON.stringify(visit(parsed));
}
