import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';

describe('committed campaign map and scene-presence reads', () => {
    let root, app, chats, lore, state, chat, sera, torvin, mapId, ordinal;
    function scenario(messages) {
        const next = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: `Scenario ${++ordinal}`,
            mutationId: `chat-${ordinal}`, messages });
        lore.attachBookToScope(next.chatId, 'People'); return next;
    }
    function mapBook(name, scopeId, label = 'Ward') {
        const book = lore.replaceBook(name, { entries: { 0: { uid: 0, comment: label, extensions: { rpgCategory: 'LOC' },
            content: '[MAP]\n' + JSON.stringify({ version: 3, site: label, kind: 'SETTLEMENT',
                areas: [{ id: 'square', name: 'Square', knowledge: 'KNOWN', connections: [], geometry: ['A square.'] }], assets: [] }) + '\n[/MAP]' },
            1: { uid: 1, comment: 'Unmapped place', content: 'Nonmap body must not cross the map wire.', extensions: { rpgCategory: 'LOC' } } } }, { scopeId });
        return book.data.entries[0].extensions.multihogStableId;
    }
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'campaign-lore-views-')); ordinal = 0;
        app = new AppStateRepository(root); lore = new LorebookRepository(root);
        chats = new ChatStateRepository({ root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
            groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') }, { reconcileProjections: false });
        state = new MultihogRepository(root);
        chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Scene', mutationId: 'chat', messages: [
            { is_user: false, mes: 'Sera Venn waits. <choices><button>Find Torvin Grey</button></choices> (Location: Ward :: Square)' },
            { is_user: true, mes: 'Torvin Grey?' },
        ] });
        const people = lore.replaceBook('People', { entries: {
            0: { uid: 0, comment: 'Sera Venn', key: ['captain'], content: 'Captain detail.', extensions: { rpgCategory: 'NPC' } },
            1: { uid: 1, comment: 'Torvin Grey', content: 'Nonmatching NPC body.', extensions: { rpgCategory: 'NPC' } },
            2: { uid: 2, comment: 'Sera Venn seed', content: 'Private seed.', extensions: { rpgCategory: 'NPC', rpgSkeleton: true } },
        } }, { scopeId: chat.chatId });
        sera = people.data.entries[0].extensions.multihogStableId; torvin = people.data.entries[1].extensions.multihogStableId;
        mapId = mapBook('Not-a-prefix', chat.chatId);
        mapBook('Foreign map', 'foreign');
    });
    afterEach(() => { state?.close(); chats?.close(); lore?.close(); app?.close(); fs.rmSync(root, { recursive: true, force: true }); });

    test('maps come from exact associations and committed footer text, without whole books or read-side writes', () => {
        const before = lore.getBook('Not-a-prefix'), revision = chats.getChat(chat.chatId).revision;
        const result = state.readCampaignMaps({ chatId: chat.chatId });
        expect(result).toMatchObject({ chatId: chat.chatId, scopeId: chat.chatId, chatRevision: revision, currentLocation: 'Ward :: Square' });
        expect(result.sites).toHaveLength(1); expect(result.sites[0]).toMatchObject({ entryId: mapId, bookRevision: 1, siteRoot: 'Ward' });
        expect(result.books).toBeUndefined(); expect(JSON.stringify(result)).not.toMatch(/Nonmap body|Captain detail|Nonmatching NPC|Foreign map/);
        expect(lore.getBook('Not-a-prefix')).toEqual(before); expect(chats.getChat(chat.chatId).revision).toBe(revision);
        expect(lore.listHistory(chat.chatId)).toHaveLength(0);
    });
    test('presence uses only the latest committed narrator, not user text, choice names, aliases or skeletons', () => {
        const result = state.readPresentSceneNpcs({ chatId: chat.chatId });
        expect(result.entries).toEqual([{ id: sera, label: 'Sera Venn', content: 'Captain detail.' }]);
        expect(JSON.stringify(result)).not.toMatch(/Nonmatching NPC|Private seed/);
        const alias = scenario([{ is_user: false, mes: 'The captain waits.' }]);
        expect(state.readPresentSceneNpcs({ chatId: alias.chatId }).entries).toEqual([]);
    });
    test('new records require full names while established NPCs allow name parts', () => {
        const next = scenario([{ is_user: false, mes: 'Sera waits.' }]);
        lore.saveScopeState({ scopeId: next.chatId, expectedRevision: 0, mutationId: 'recent', state: { routerLog: [{ record: [sera] }] } });
        expect(state.readPresentSceneNpcs({ chatId: next.chatId }).entries).toEqual([]);
        lore.saveScopeState({ scopeId: next.chatId, expectedRevision: 1, mutationId: 'updated', state: { routerLog: [{ record: [`${sera} (updated)`] }] } });
        expect(state.readPresentSceneNpcs({ chatId: next.chatId }).entries[0].id).toBe(sera);
    });
    test('hidden-output preference and summary exclusion use committed configuration and message metadata', () => {
        const next = scenario([{ is_user: false, mes: 'Sera Venn waits.' }, { is_user: false, is_hidden: true, mes: 'Torvin Grey waits.' },
            { is_user: false, mes: 'Irrelevant summary', extra: { summary: true } }]);
        expect(state.readPresentSceneNpcs({ chatId: next.chatId }).entries.map(row => row.id)).toEqual([sera]);
        state.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 0,
            mutationId: 'hidden', operations: [{ type: 'set', path: 'routerIncludeHidden', value: true }] });
        expect(state.readPresentSceneNpcs({ chatId: next.chatId }).entries.map(row => row.id)).toEqual([torvin]);
    });
    test('ambiguous mapped roots and missing campaigns fail instead of choosing arbitrary/global content', () => {
        expect(() => state.readCampaignMaps({ chatId: 'missing' })).toThrow(expect.objectContaining({ code: 'CHAT_NOT_FOUND' }));
        expect(() => state.readPresentSceneNpcs({})).toThrow(expect.objectContaining({ code: 'CHAT_NOT_FOUND' }));
        mapBook('Duplicate root', chat.chatId);
        expect(() => state.readCampaignMaps({ chatId: chat.chatId })).toThrow(/Ambiguous mapped site/);
    });
});
