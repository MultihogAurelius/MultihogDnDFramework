/** Read-only identity accepted by the campaign store. */
import { getActiveDatabaseCampaignId } from './sqlite-state-store.js';

/** Identity accepted by the campaign store, never a name or mutable runtime/context fallback. */
export function getActiveChatId() { return getActiveDatabaseCampaignId() || null; }
