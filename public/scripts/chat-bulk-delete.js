/**
 * Returns the canonical selection key for a chat entry in Chat History.
 * @param {{ chatId?: string, fileName?: string }} item Chat entry descriptor.
 * @returns {string} Canonical selection key.
 */
export function getChatSelectionKey(item) {
    return String(item?.chatId || item?.fileName || '').trim();
}

/**
 * Normalizes a chat entry descriptor into a stored selection record.
 * @param {{ key?: string, chatId?: string, fileName?: string, revision?: number, loadToken?: string }} item Chat item.
 * @param {string} key Canonical selection key.
 * @returns {{ key: string, chatId: string, fileName: string, revision: number, loadToken: string }} Normalized record.
 */
function normalizeSelectionRecord(item, key) {
    return {
        key,
        chatId: String(item?.chatId || ''),
        fileName: String(item?.fileName || ''),
        revision: Number(item?.revision || 0),
        loadToken: String(item?.loadToken || ''),
    };
}

/**
 * Manages multi-select state for bulk deleting chats in Chat History.
 */
export class ChatBulkSelectionState {
    isActive = false;
    selected = new Map();
    lastAnchorKey = null;

    /**
     * Enters bulk selection mode.
     */
    enter() {
        this.isActive = true;
    }

    /**
     * Exits bulk selection mode and clears all selections and anchor state.
     */
    exit() {
        this.isActive = false;
        this.selected.clear();
        this.lastAnchorKey = null;
    }

    /**
     * Toggles bulk selection mode on or off.
     * @returns {boolean} Whether bulk selection mode is active after toggling.
     */
    toggleMode() {
        if (this.isActive) {
            this.exit();
        } else {
            this.enter();
        }
        return this.isActive;
    }

    /**
     * Checks whether a chat key is currently selected.
     * @param {string} key Canonical chat selection key.
     * @returns {boolean} True if selected.
     */
    isSelected(key) {
        return this.selected.has(key);
    }

    /**
     * Toggles a single item or a Shift+Click range across visible items.
     * @param {object} item Target chat item.
     * @param {object[]} [visibleItems=[]] Currently visible chat items in display order.
     * @param {object} [options={}] Toggle options.
     * @param {boolean} [options.shiftKey=false] Whether Shift was held during selection.
     */
    toggleItem(item, visibleItems = [], { shiftKey = false } = {}) {
        const key = getChatSelectionKey(item);
        if (!key) {
            return;
        }

        if (shiftKey && this.lastAnchorKey) {
            const anchorIdx = visibleItems.findIndex(entry => getChatSelectionKey(entry) === this.lastAnchorKey);
            const targetIdx = visibleItems.findIndex(entry => getChatSelectionKey(entry) === key);
            if (anchorIdx >= 0 && targetIdx >= 0) {
                const shouldSelect = !this.selected.has(key);
                const start = Math.min(anchorIdx, targetIdx);
                const end = Math.max(anchorIdx, targetIdx);
                for (let i = start; i <= end; i++) {
                    const visibleItem = visibleItems[i];
                    const visibleKey = getChatSelectionKey(visibleItem);
                    if (!visibleKey) continue;
                    if (shouldSelect) {
                        this.selected.set(visibleKey, normalizeSelectionRecord(visibleItem, visibleKey));
                    } else {
                        this.selected.delete(visibleKey);
                    }
                }
                this.lastAnchorKey = key;
                return;
            }
        }

        if (this.selected.has(key)) {
            this.selected.delete(key);
        } else {
            this.selected.set(key, normalizeSelectionRecord(item, key));
        }
        this.lastAnchorKey = key;
    }

    /**
     * Selects or deselects all currently visible items without discarding off-filter selections.
     * @param {object[]} visibleItems Currently visible chat items.
     * @param {boolean} selectAll Whether to select (true) or deselect (false) visible items.
     */
    setVisibleSelection(visibleItems, selectAll) {
        for (const item of visibleItems) {
            const key = getChatSelectionKey(item);
            if (!key) continue;
            if (selectAll) {
                this.selected.set(key, normalizeSelectionRecord(item, key));
            } else {
                this.selected.delete(key);
            }
        }
        this.lastAnchorKey = null;
    }

    /**
     * Refreshes stored metadata for selected items that appear in the latest visible list.
     * @param {object[]} visibleItems Currently visible chat items.
     */
    syncVisibleMetadata(visibleItems) {
        for (const item of visibleItems) {
            const key = getChatSelectionKey(item);
            if (key && this.selected.has(key)) {
                this.selected.set(key, normalizeSelectionRecord(item, key));
            }
        }
    }

    /**
     * Summarizes selection counts relative to the currently visible items.
     * @param {object[]} visibleItems Currently visible chat items.
     * @returns {{ visibleCount: number, visibleSelectedCount: number, totalSelected: number, allVisibleSelected: boolean, someVisibleSelected: boolean }} Selection summary.
     */
    getVisibleSelectionSummary(visibleItems) {
        const visibleCount = visibleItems.length;
        let visibleSelectedCount = 0;
        for (const item of visibleItems) {
            const key = getChatSelectionKey(item);
            if (key && this.selected.has(key)) {
                visibleSelectedCount++;
            }
        }
        const totalSelected = this.selected.size;
        const allVisibleSelected = visibleCount > 0 && visibleSelectedCount === visibleCount;
        const someVisibleSelected = visibleSelectedCount > 0 && visibleSelectedCount < visibleCount;
        return {
            visibleCount,
            visibleSelectedCount,
            totalSelected,
            allVisibleSelected,
            someVisibleSelected,
        };
    }

    /**
     * Returns all currently selected chat records.
     * @returns {Array<{ key: string, chatId: string, fileName: string, revision: number, loadToken: string }>} Selected items.
     */
    getSelectedItems() {
        return Array.from(this.selected.values());
    }
}

/**
 * Executes bulk deletion for selected character or group chats, deferring active-chat replacement until the batch completes.
 * @param {object} params Execution parameters.
 * @param {Array<{ chatId: string, fileName: string, revision: number, loadToken: string }>} params.items Selected chat items.
 * @param {boolean} params.isGroup Whether deleting chats within a group.
 * @param {string} params.currentChatId Active chat ID at the time bulk deletion starts.
 * @param {() => ({ chatId?: string, name?: string, revision?: number, loadToken?: string } | null)} [params.getCurrentIdentity] Returns the live active chat identity.
 * @param {(identity: object, item: object) => Promise<void>} params.deleteCharacterChat Deletes a single character chat.
 * @param {() => Promise<void>} params.replaceActiveCharacterChat Replaces the active character chat after deletion.
 * @param {(items: object[]) => Promise<{ deleted: object[], failed: Array<{ item: object, error: unknown }>, deletedCurrent: boolean }>} params.deleteGroupChatsBatch Deletes group chats in a batch.
 * @returns {Promise<{ deletedCount: number, failed: Array<{ item: object, error: unknown }>, deletedCurrent: boolean }>} Deletion outcome summary.
 */
export async function executeBulkChatDelete({
    items,
    isGroup,
    currentChatId,
    getCurrentIdentity,
    deleteCharacterChat,
    replaceActiveCharacterChat,
    deleteGroupChatsBatch,
}) {
    if (!Array.isArray(items) || items.length === 0) {
        return { deletedCount: 0, failed: [], deletedCurrent: false };
    }

    if (isGroup) {
        const result = await deleteGroupChatsBatch(items);
        return {
            deletedCount: result.deleted.length,
            failed: result.failed,
            deletedCurrent: Boolean(result.deletedCurrent),
        };
    }

    let deletedCount = 0;
    const failed = [];
    let deletedCurrent = false;

    for (const item of items) {
        const liveIdentity = getCurrentIdentity?.() || null;
        const isCurrent = Boolean(
            (currentChatId && item.chatId === currentChatId)
            || (!currentChatId && liveIdentity?.name && item.fileName === liveIdentity.name),
        );
        const identity = (isCurrent && liveIdentity?.chatId === item.chatId && liveIdentity?.loadToken)
            ? liveIdentity
            : {
                chatId: item.chatId,
                name: item.fileName,
                revision: Number(item.revision || 0),
                loadToken: item.loadToken || '',
            };

        try {
            await deleteCharacterChat(identity, item);
            deletedCount++;
            if (isCurrent) {
                deletedCurrent = true;
            }
        } catch (error) {
            failed.push({ item, error });
        }
    }

    if (deletedCurrent) {
        await replaceActiveCharacterChat();
    }

    return { deletedCount, failed, deletedCurrent };
}
