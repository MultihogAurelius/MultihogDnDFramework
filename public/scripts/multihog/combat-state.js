/** Pure shared interpretation of the committed Tracker memo. */
export function isCombatMemoActive(memo) {
    const match = String(memo || '').match(/\[COMBAT\]([\s\S]*?)\[\/COMBAT\]/i);
    if (!match) return false;
    const body = match[1].trim();
    return body.length > 0 && !/^END_COMBAT$/i.test(body);
}
