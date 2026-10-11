import crypto from 'node:crypto';
import { parseGeneratedCustomField, customFieldTags } from './custom-field-generation.js';
import { syncChatSetupCatalogs, captureChatSetupRecord, setChatSetupItemEnabled } from '../../public/scripts/extensions/multihog/src/state/chat-setup.js';

/** Caller owns the unified transaction. Never accepts a browser catalog or activation snapshot. */
export function applyCustomFieldDraft(settings, field, chatId) {
    const reserved = [...customFieldTags(settings), ...(settings.trackerModuleDatabase || []).map(row => row.tag)];
    const parsed = parseGeneratedCustomField(JSON.stringify(field), reserved);
    const record = { ...parsed, id: crypto.randomUUID(), enabled: true, scope: chatId ? 'chat' : 'global' };
    settings.customFields ||= [];
    settings.customFields.push(record);
    setChatSetupItemEnabled(settings, 'customField', record, true);
    syncChatSetupCatalogs(settings);
    if (chatId) captureChatSetupRecord(settings);
    return { fieldId: record.id, fieldTag: record.tag };
}
