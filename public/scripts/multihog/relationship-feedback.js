import { getChatIdentity, getChatViewSignal } from '../chat-state-client.js';
import { getActiveDatabaseCampaignId, onStateViewsChanged, readStateComponent }
    from '../extensions/multihog/src/state/sqlite-state-store.js';
import { showRelationshipFloatFeedback } from '../extensions/multihog/src/state/relationship-dom.js';
import { readCampaignLoreCatalog } from './lore-catalog.js';

function feedbackEnabled(chatId) {
    return readStateComponent('global-config', { fields: ['npcRelationshipToast'] }).value.npcRelationshipToast
        && readStateComponent('campaign-config', { chatId, fields: ['npcRelationshipBars'] }).value.npcRelationshipBars;
}

export function bindRelationshipFeedback() {
    let previous;

    function update() {
        const chatId = getActiveDatabaseCampaignId();
        if (!chatId) {
            previous = undefined;
            return;
        }
        const signal = getChatViewSignal();
        const old = previous;
        const snapshot = readStateComponent('tracker', { chatId, fields: ['npcRelationshipValues'] });
        const values = snapshot.value.npcRelationshipValues || {};
        previous = { chatId, signal, revision: snapshot.revision, values };
        const identity = getChatIdentity();
        if (old?.chatId !== chatId || old.signal !== signal || old.revision >= snapshot.revision
            || identity.state !== 'loaded' || identity.chatId !== chatId || !feedbackEnabled(chatId)) return;

        const changes = [];
        for (const [id, scores] of Object.entries(values)) {
            for (const field of ['friendship', 'affection']) {
                const delta = Number(scores?.[field] ?? 0) - Number(old.values[id]?.[field] ?? 0);
                if (Number.isFinite(delta) && delta !== 0) changes.push({ id, field, delta });
            }
        }
        if (!changes.length) return;

        const isCurrent = () => !signal.aborted && getActiveDatabaseCampaignId() === chatId && feedbackEnabled(chatId);
        void readCampaignLoreCatalog().catch(() => ({ entries: [] })).then(({ entries }) => {
            if (!isCurrent()) return;
            const names = new Map(entries.map(({ id, label }) => [id, label]));
            for (const { id, field, delta } of changes) {
                showRelationshipFloatFeedback({ npc: names.get(id) || '', field, delta, isCurrent });
            }
        });
    }

    update();
    return onStateViewsChanged(update);
}
