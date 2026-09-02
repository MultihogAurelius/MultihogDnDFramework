import { runtimeState } from '../../app/runtime-state.js';

/** A SQLite chat rename changes only its display name; campaign identity is immutable. */
export function onChatRenamedMigrate(detail) {
    const stableId = String(detail?.chatId || SillyTavern.getContext().getCurrentChatId?.() || '');
    if (!stableId) return false;
    runtimeState.currentChatId = stableId;
    return true;
}
