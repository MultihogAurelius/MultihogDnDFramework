/** UI layout only. No campaign bodies, prompts, transcripts or recovery state. */
const KEY = 'rpg_tracker_detached';

export function loadDetached() {
    try { return new Set(JSON.parse(localStorage.getItem(KEY) || '[]')); }
    catch { return new Set(); }
}

export function saveDetached(tags) {
    localStorage.setItem(KEY, JSON.stringify([...tags]));
}
