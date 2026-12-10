import {
    characters,
    syncSwipeToMes,
    this_chid,
    openCharacterChat,
    getRequestHeaders,
    chat,
    getCurrentChatDetails,
} from '../script.js';
import {
    openGroupChat,
    selected_group,
} from './group-chats.js';
import { loader } from './action-loader.js';
import { t } from './i18n.js';
import { branchSqliteChat, getChatIdentity } from './chat-state-client.js';
import { openChatReference } from './chat-reference-navigation.js';

import {
    getUniqueName,
} from './utils.js';

/**
 * Gets the names of existing chats for the current character or group.
 * @returns {Promise<string[]>} - Returns a promise that resolves to an array of existing chat names.
 */
async function getExistingChatNames() {
    if (selected_group) {
        const response = await fetch('/api/chats/list', { method: 'POST', headers: getRequestHeaders(),
            body: JSON.stringify({ kind: 'group', ownerKey: selected_group }) });
        if (!response.ok) return [];
        return (await response.json()).chats?.map(item => item.name) || [];
    }

    if (this_chid === undefined) {
        return [];
    }

    const character = characters[this_chid];
    if (!character) {
        return [];
    }

    const response = await fetch('/api/characters/chats', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({ avatar_url: character.avatar, simple: true }),
    });

    if (response.ok) {
        const data = await response.json();
        const chats = Object.values(data).map(x => x.file_name.replace('.jsonl', ''));
        return [...chats];
    }

    return [];
}

/**
 * Capture only the boundary variant; SQLite clones the transcript rows itself.
 * @param {number} mesId
 * @param {{swipeId?: number|null}} [options={}]
 * @returns {ChatMessage|null}
 */
function getBranchMessageSnapshot(mesId, { swipeId = null } = {}) {
    const snapshot = structuredClone(chat[mesId]);

    if (swipeId === null) {
        return snapshot;
    }

    if (!syncSwipeToMes(null, swipeId, snapshot)) {
        return null;
    }

    return snapshot;
}

// Export is used by Timelines extension. Do not remove.
export async function createBranch(mesId, { swipeId = null, sourceChatId = null } = {}) {
    return (await createBranchReference(mesId, { swipeId, sourceChatId }))?.chatId;
}

async function createBranchReference(mesId, { swipeId = null, sourceChatId = null } = {}) {
    const sourceIdentity = getChatIdentity();
    if (sourceChatId && sourceIdentity.chatId !== sourceChatId) {
        throw new Error('The requested branch source is no longer loaded.');
    }
    if (!chat.length) {
        toastr.warning('The chat is empty.', 'Branch creation failed');
        return;
    }

    if (mesId < 0 || mesId >= chat.length) {
        toastr.warning('Invalid message ID.', 'Branch creation failed');
        return;
    }

    const lastMes = chat[mesId];
    const mainChatName = (getCurrentChatDetails()).sessionName;
    const selectedSwipeId = swipeId === null ? null : Number(swipeId);

    if (selectedSwipeId !== null && (!Number.isInteger(selectedSwipeId) || selectedSwipeId < 0 || selectedSwipeId >= (lastMes?.swipes?.length ?? 0))) {
        toastr.warning('Invalid swipe ID.', 'Branch creation failed');
        return;
    }

    function buildBranchName(name, i) {
        // Strip off existing suffixes, then build new name
        let cleanName = name.replace(/ - Branch #\d+$/, '');
        // Strip off legacy old name prefix too
        cleanName = cleanName.replace(/^Branch #\d+ - /, '');
        return `${cleanName} - Branch #${i}`;
    }
    const branchMessagePayload = getBranchMessageSnapshot(mesId, { swipeId: selectedSwipeId });
    if (!branchMessagePayload) {
        toastr.warning('Could not prepare the selected swipe for branching.', 'Branch creation failed');
        return;
    }
    const headers = getRequestHeaders();
    const existingChats = await getExistingChatNames();
    const name = getUniqueName(mainChatName, (x) => existingChats.includes(x), { nameBuilder: buildBranchName, startIndex: 1 });
    if (!name) {
        console.error('Could not generate a unique branch name.');
        toastr.error('Could not generate a unique branch name.', 'Branch creation failed');
        return;
    }

    const created = await branchSqliteChat({
        identity: sourceIdentity,
        name,
        throughMessageId: lastMes.message_id,
        branchMessagePayload,
        headers,
    });
    // append to branches list if it exists
    // otherwise create it
    if (typeof lastMes.extra !== 'object') {
        lastMes.extra = {};
    }
    if (typeof lastMes.extra.branches !== 'object') {
        lastMes.extra.branches = [];
    }
    const chatId = typeof created === 'string' ? created : created?.chatId;
    lastMes.extra.branches.push({ chatId, label: name });
    return { chatId, label: name };
}

/**
 * Creates a new branch from the message with the given ID
 * @param {number} mesId Message ID
 * @param {{swipeId?: number|null}} [options={}] Branch options
 * @returns {Promise<string?>} Branch file name
 */
export async function branchChat(mesId, { swipeId = null } = {}) {
    if (this_chid === undefined && !selected_group) {
        toastr.info('No character selected.', 'Create Branch');
        return null;
    }

    const sourceChatId = getChatIdentity().chatId, groupId = selected_group;
    const reference = await createBranchReference(mesId, { swipeId, sourceChatId });
    if (!reference) {
        return null;
    }

    // A late completed branch remains available without redirecting a different visible chat.
    if (getChatIdentity().chatId === sourceChatId && selected_group === groupId) {
        await openChatReference(reference, { groupId, openGroupChat, openCharacterChat });
    }
    return reference.chatId;
}

export function initBookmarks() {
    $(document).on('click', '.select_chat_block', async function () {
        if ($('#select_chat_popup').hasClass('bulk_delete_mode')) return;

        const fileName = $(this).attr('file_name');
        if (!fileName) return;
        const chatId = $(this).attr('chat_id');
        const loaderHandle = loader.show({
            slug: 'chat-load',
            title: t`Chat History`,
            message: t`Loading chat…`,
            toastMode: loader.ToastMode.STATIC,
        });

        try {
            if (selected_group) {
                await openGroupChat(selected_group, chatId || fileName);
            } else {
                await openCharacterChat(fileName, chatId || '');
            }
        } finally {
            await loaderHandle.hide();
        }

        $('#shadow_select_chat_popup').css('display', 'none');
    });
}
