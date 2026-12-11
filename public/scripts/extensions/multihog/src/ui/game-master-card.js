import { multihogFetch } from '../../../../multihog/api-fetch.js';
import { characters, createNarratorCampaign, getCharacters, getRequestHeaders, selectCharacterById } from '../../../../../script.js';
import {
    buildGameMasterCharacterCreatePayload,
    findCharacterByName,
    GAME_MASTER_CARD_NAME,
    resolveNarratorCardName,
} from './game-master-card-lib.js';

export {
    buildGameMasterCharacterCreatePayload,
    findCharacterByName,
    GAME_MASTER_CARD_NAME,
    normalizeCharacterName,
    resolveNarratorCardName,
} from './game-master-card-lib.js';

async function getOrCreateNarratorCard(name, signal) {
    const headers = getRequestHeaders();
    const response = await multihogFetch('/api/characters/all', { method: 'POST', headers, body: JSON.stringify({}), signal });
    if (!response.ok) throw new Error(await response.text());
    const existing = findCharacterByName(await response.json(), name);
    if (existing?.avatar) return { avatar: existing.avatar, created: false };

    signal?.throwIfAborted();
    const saved = await multihogFetch('/api/characters/create', {
        method: 'POST', headers, body: JSON.stringify(buildGameMasterCharacterCreatePayload(name)),
    });
    if (!saved.ok) throw new Error(await saved.text());
    const avatar = (await saved.text()).trim();
    if (!avatar) throw new Error('The narrator card could not be created.');
    return { avatar, created: true };
}

export async function openGameMasterCampaign(signal, title) {
    const { avatar } = await getOrCreateNarratorCard(GAME_MASTER_CARD_NAME, signal);
    signal.throwIfAborted();
    await getCharacters();
    return createNarratorCampaign(avatar, signal, title);
}

/**
 * Create an empty narrator card, or select it if it already exists.
 * @param {{ name?: string }} [options]
 * @returns {Promise<{ ok: boolean, created: boolean, selected: boolean, avatar: string, name: string }>}
 */
export async function createOrSelectGameMasterCard(options = {}) {
    const name = resolveNarratorCardName(options.name);
    let avatar = '', created = false;
    try {
        ({ avatar, created } = await getOrCreateNarratorCard(name));
        await getCharacters();
        const index = characters.findIndex(card => card.avatar === avatar);
        const selected = index >= 0;
        if (selected) {
            await selectCharacterById(index);
            if (created) globalThis.toastr?.success?.(`Created and selected "${name}".`, 'Multihog D&D Framework');
            else globalThis.toastr?.info?.(`"${name}" already exists — selected it.`, 'Multihog D&D Framework');
        }
        return { ok: true, created, selected, avatar, name };
    } catch (err) {
        const msg = String(err?.message || err || 'Failed to open the narrator card.');
        globalThis.toastr?.error?.(msg.substring(0, 180), 'Multihog D&D Framework');
        return { ok: false, created, selected: false, avatar, name };
    }
}
