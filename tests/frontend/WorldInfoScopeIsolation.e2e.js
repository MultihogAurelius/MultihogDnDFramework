import { expect, test } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test('native chat, character, and persona links cannot activate scoped lore', async ({ page }) => {
    await testSetup.awaitST({ page });
    const sources = await page.evaluate(async () => {
        const { characters, this_chid, chat_metadata, getRequestHeaders } = await import('/script.js');
        const { power_user } = await import('/scripts/power-user.js');
        const { METADATA_KEY, assignLorebookToChat, getNativeLoreLinkOptions, getSortedEntries, updateWorldInfoList } = await import('/scripts/world-info.js');
        const { waitUntilCondition } = await import('/scripts/utils.js');
        const scopeId = crypto.randomUUID();
        const scoped = `Scoped fixture ${scopeId}`;
        const ordinary = `Ordinary fixture ${scopeId}`;
        const post = async (endpoint, body) => {
            const response = await fetch(`/api/worldinfo/${endpoint}`, {
                method: 'POST', headers: getRequestHeaders(), body: JSON.stringify(body),
            });
            if (!response.ok) throw new Error(`${endpoint} returned ${response.status}`);
        };
        const originalCharacter = characters[this_chid];
        const originalChat = chat_metadata[METADATA_KEY];
        const originalPersona = power_user.persona_description_lorebook;
        const created = [];
        try {
            await post('entries/commit', { scopeId, mutationId: crypto.randomUUID(), operations: [
                { op: 'create', book: scoped, category: 'EVENT', label: 'Scoped fixture', content: 'Scoped only.' },
            ] });
            created.push(scoped);
            await post('edit', { name: ordinary, expectedRevision: 0, data: {
                entries: { 0: { uid: 0, comment: 'Ordinary fixture', content: 'Native lore.' } },
            } });
            created.push(ordinary);
            await updateWorldInfoList();
            const options = linked => getNativeLoreLinkOptions(linked).filter(option => created.includes(option.value));
            const newChoices = options().map(option => option.value === ordinary ? 'ordinary' : 'scoped');
            const existingScopeOption = options([scoped]).find(option => option.value === scoped);
            chat_metadata[METADATA_KEY] = scoped;
            const openPicker = assignLorebookToChat({ shiftKey: true, altKey: false });
            const picker = () => document.querySelector('dialog[open] .chat_world_info_selector');
            await waitUntilCondition(picker, 5000);
            const chatPicker = { retainedSelection: picker().value === scoped,
                ordinaryAvailable: Array.from(picker().options).some(option => option.value === ordinary) };
            picker().closest('dialog').querySelector('.popup-button-ok').click();
            await openPicker;
            const read = async book => (await getSortedEntries()).some(entry => entry.world === book);
            const check = async select => {
                select(scoped);
                const scopedRead = await read(scoped);
                select(ordinary);
                const ordinaryRead = await read(ordinary);
                select('');
                return { scoped: scopedRead, ordinary: ordinaryRead };
            };
            chat_metadata[METADATA_KEY] = '';
            power_user.persona_description_lorebook = '';
            characters[this_chid] = { ...originalCharacter, data: { ...originalCharacter?.data, extensions: {} } };
            return {
                newChoices,
                existingScopeOption: { selected: existingScopeOption?.selected, labelled: existingScopeOption?.text !== scoped },
                chatPicker,
                chat: await check(book => { chat_metadata[METADATA_KEY] = book; }),
                character: await check(book => { characters[this_chid].data.extensions.world = book; }),
                persona: await check(book => { power_user.persona_description_lorebook = book; }),
            };
        } finally {
            if (originalCharacter) characters[this_chid] = originalCharacter;
            else delete characters[this_chid];
            chat_metadata[METADATA_KEY] = originalChat;
            power_user.persona_description_lorebook = originalPersona;
            if (created.includes(scoped)) await post('scope/delete', { scopeId });
            for (const name of created) await post('delete', { name });
            await updateWorldInfoList();
        }
    });
    expect(sources).toEqual({
        newChoices: ['ordinary'],
        existingScopeOption: { selected: true, labelled: true },
        chatPicker: { retainedSelection: true, ordinaryAvailable: true },
        chat: { scoped: false, ordinary: true },
        character: { scoped: false, ordinary: true },
        persona: { scoped: false, ordinary: true },
    });
});
