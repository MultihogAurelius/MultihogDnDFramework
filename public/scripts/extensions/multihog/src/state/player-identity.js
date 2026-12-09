/** Read the display name from the Tracker's player sheet. */
export function extractCharNameFromMemo(memo) {
    const block = String(memo || '').match(/\[CHARACTER\]([\s\S]*?)\[\/CHARACTER\]/i)?.[1];
    if (!block) return '';
    const firstLine = block.replace(/<[^>]+>/g, '').trim().split('\n')[0]
        .replace(/^\(\((?:HP|HPB|HPBAR|BAR|B)\)\)\s*/i, '').replace(/^[-*+•]\s+/, '');
    const nameField = block.match(/^\s*(?:Name|Character Name)\s*[:|]\s*([^\n|[<]+)/im)?.[1];
    const header = firstLine.match(/^([^:]+)(?::\s*(.*))?$/);
    const heading = header?.[1] || '';
    const stats = header?.[2];
    const hasClass = /\s*\([^)]*\)\s*$/.test(heading);
    const hasHealth = stats && /^(?:[\d,]+|\?+)\s*(?:\/\s*(?:[\d,]+|\?+))?\s*HP\b/i.test(stats);
    const headerName = stats === undefined || hasClass || hasHealth ? heading.replace(/\s*\([^)]*\)\s*$/, '') : '';
    const name = (nameField || headerName).trim();
    return /^(character|unknown|user|name|combat|gear|proficiencies|attr|saves|skills|traits|hd|status)$/i.test(name)
        || /\{\{/.test(name) ? '' : name;
}

/** PC Card identity takes precedence over the mechanical sheet. */
export function resolveCampaignPlayer(tracker) {
    const card = tracker?.playerCharacter;
    return {
        name: String(card?.name || '').trim() || extractCharNameFromMemo(tracker?.currentMemo),
        bio: String(card?.bio || '').trim(),
    };
}
