import { createVisualReferenceEditor } from './visual-reference-editor.js';
import { fetchSrcAsDataUrl } from '../extensions/multihog/npc-library.js';

/** Attach native card bytes to the acknowledged player, never card-name aliases. */
export async function importPlayerAvatar(avatar, session) {
    if (!avatar || avatar === 'none') return null;
    if (typeof avatar !== 'string' || avatar.length > 500) throw new TypeError('A native character avatar filename is required.');
    session.assertCurrent();
    // Capture after Tracker acknowledgement, but before the asynchronous image read.
    const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'player', selector: { kind: 'player' } });
    const bytes = await fetchSrcAsDataUrl(`/characters/${encodeURIComponent(avatar)}`);
    session.assertCurrent();
    editor.assertCurrent();
    const result = await editor.apply(bytes);
    session.assertCurrent();
    return result;
}
