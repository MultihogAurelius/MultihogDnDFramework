import { formatInWorldTime } from '../../public/scripts/multihog/time-format.js';

/** Read inside the caller's transaction; never consult process-wide browser defaults. */
export function formatCampaignTime(database, chatId, minutes) {
    const row = database.prepare(`SELECT payload FROM multihog_components
        WHERE scope_type = 'campaign' AND scope_id = ? AND component_name = 'scheduler'`).get(chatId);
    const scheduler = row ? JSON.parse(row.payload) : {};
    return formatInWorldTime(minutes, scheduler);
}
