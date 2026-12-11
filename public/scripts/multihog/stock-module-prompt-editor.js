import { generateUuid } from './uuid.js';
import { readStateComponent, commitCampaignValues } from '../extensions/multihog/src/state/sqlite-state-store.js';
import { getChatViewSignal } from '../chat-state-client.js';
import { DEFAULT_STOCK_PROMPTS, PAGE_SIZE, BLOCK_ORDER } from '../extensions/multihog/constants.js';

/** A stock prompt and its pagination share one captured campaign revision and exact retry. */
export function createStockModulePromptEditor(key, tag, { read = readStateComponent, write = commitCampaignValues,
    signal = getChatViewSignal(), mutationId = generateUuid } = {}) {
    if (!Object.hasOwn(DEFAULT_STOCK_PROMPTS, key) || ![...BLOCK_ORDER, 'BENCHED PARTY'].includes(tag)) throw new TypeError('A known stock module prompt is required.');
    const view = read('campaign-config', { fields: ['stockPrompts', 'modulePageSizes'] });
    let pending, running = false;
    return { prompt: view.value.stockPrompts?.[key] ?? DEFAULT_STOCK_PROMPTS[key], pageSize: view.value.modulePageSizes?.[tag] ?? (tag === 'SPELLS' ? 5 : PAGE_SIZE),
        async save(prompt, pageSize) {
            if (signal.aborted) throw new Error('The module editor campaign changed.');
            if (running) throw new Error('The module save is already running.');
            if (typeof prompt !== 'string' || prompt.length > 256 * 1024 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 99) throw new TypeError('Valid module text and pagination are required.');
            const fingerprint = JSON.stringify([prompt, pageSize]);
            if (pending && pending.fingerprint !== fingerprint) throw new Error('Retry the original pending module change or reload.');
            pending ||= { fingerprint, values: { stockPrompts: { ...view.value.stockPrompts, [key]: prompt },
                modulePageSizes: { ...view.value.modulePageSizes, [tag]: pageSize } },
            options: { chatId: view.scopeId, expectedRevision: view.revision, mutationId: mutationId() } };
            running = true;
            try {
                const result = await write(pending.values, pending.options);
                if (signal.aborted) return { detached: true };
                if (result?.scopeId !== view.scopeId || result.component !== 'campaign-config' || !Number.isSafeInteger(result.revision)
                    || result.revision < view.revision || result.revision > view.revision + 1
                    || result.value?.stockPrompts?.[key] !== prompt || result.value?.modulePageSizes?.[tag] !== pageSize) {
                    throw new Error('Invalid module save acknowledgement. Reload before editing.');
                }
                return { ...result, detached: false };
            } finally { running = false; }
        },
    };
}
