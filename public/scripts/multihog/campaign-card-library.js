import { readVisualState } from './visual-state.js';
import { readNpcLibrary, saveNpcToLibrary } from '../extensions/multihog/npc-library.js';
import { findLibraryNpcByName, extractLibraryIdentityContent } from '../extensions/multihog/npc-library-lib.js';
import { lookupCustomPortraitSrc, resolvePortraitSrcForPlayerCharacter } from '../extensions/multihog/portraits.js';

export const saveCampaignNpcToLibrary = async (item, { isPlayer = false } = {}) => {
    const name = String(item?.label || item?.name || '').trim();
    if (!name) {
        toastr['warning']('This card has no name to save.', 'Library');
        return;
    }
    const s = readVisualState();
    const existing = findLibraryNpcByName({ npcLibrary: readNpcLibrary() }, name);
    if (existing && !confirm(`"${name}" is already in the Library. Overwrite it?`)) return;
    try {
        const campaignPortrait = isPlayer
            ? resolvePortraitSrcForPlayerCharacter(s, name)
            : lookupCustomPortraitSrc(s, name, undefined, item.id);
        await saveNpcToLibrary({
            name,
            content: extractLibraryIdentityContent(item.renderedCore ? `[CORE]\n${item.renderedCore}\n[/CORE]` : item.content || ''),
            keys: item.keys || [name],
            // Only pass portraitSrc when the campaign card has one — omitting
            // it preserves an existing library portrait on overwrite.
            ...(campaignPortrait ? { portraitSrc: campaignPortrait } : {}),
        }, { overwriteId: existing?.id });
        toastr['success'](`Saved "${name}" to the Library.`, 'Library');
    } catch (err) {
        toastr['error'](`Failed to save card: ${String(err.message || err).substring(0, 120)}`, 'Library');
    }
};
