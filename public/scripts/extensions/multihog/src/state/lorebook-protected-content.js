/** Generic lore rewrites preserve identity and objective map blocks verbatim. */
export function protectCoreBlock(originalContent, newContent) {
    if (!originalContent) return newContent;
    let protectedContent = String(newContent || '');
    const coreRegex = /\[CORE\]([\s\S]*?)\[\/CORE\]/gi;
    const originalCoreMatch = originalContent.match(coreRegex);
    if (originalCoreMatch) {
        const originalCoreBlock = originalCoreMatch.join('\n');
        const newCoreMatch = protectedContent.match(coreRegex);
        let restored = false;
        protectedContent = newCoreMatch
            ? protectedContent.replace(coreRegex, () => {
                const block = restored ? '' : originalCoreBlock;
                restored = true;
                return block;
            })
            : `${originalCoreBlock}${protectedContent ? `\n${protectedContent}` : ''}`;
    }
    const mapRegex = /\[MAP\]([\s\S]*?)\[\/MAP\]/gi;
    const originalMapMatch = originalContent.match(mapRegex);
    if (originalMapMatch) {
        const originalMapBlock = originalMapMatch.join('\n');
        const newMapMatch = protectedContent.match(mapRegex);
        let restored = false;
        protectedContent = newMapMatch
            ? protectedContent.replace(mapRegex, () => {
                const block = restored ? '' : originalMapBlock;
                restored = true;
                return block;
            })
            : `${protectedContent.trimEnd()}${protectedContent.trim() ? '\n\n' : ''}${originalMapBlock}`;
    }
    return protectedContent;
}
