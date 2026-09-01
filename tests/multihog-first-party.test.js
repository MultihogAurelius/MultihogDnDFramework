import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    assertCampaignRegistryExhaustive,
    CAMPAIGN_STATE_KEYS,
    mergeCampaignComponents,
    MULTIHOG_COMPONENTS,
} from '../public/scripts/multihog/schema-registry.js';
import { AppStateRepository } from '../src/app-state/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { MultihogMutationReuseError, MultihogRevisionConflictError } from '../src/multihog/errors.js';
import { MultihogRepository } from '../src/multihog/repository.js';

function makeDirectories() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-first-party-'));
    const directories = {
        root,
        chats: path.join(root, 'chats'),
        groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'),
        worlds: path.join(root, 'worlds'),
    };
    for (const directory of Object.values(directories).slice(1)) fs.mkdirSync(directory, { recursive: true });
    return directories;
}

describe('first-party Multihog state', () => {
    let directories;
    let app;
    let chats;
    let multihog;
    let chat;

    beforeEach(() => {
        directories = makeDirectories();
        app = new AppStateRepository(directories.root);
        app.commitDocument({
            type: 'multihog-global', key: 'current', expectedRevision: 0, mutationId: 'legacy-global',
            value: { enabled: true, theme: 'night' },
        });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false });
        chat = chats.createChat({
            kind: 'character', ownerKey: 'sera', name: 'Campaign', messages: [], mutationId: 'create-chat',
        });
        app.commitDocument({
            type: 'multihog-campaign', key: chat.chatId, expectedRevision: 0, mutationId: 'legacy-campaign',
            value: {
                currentMemo: 'The live memo', dungeonReality: { sites: { mine: {} } },
                customPortraits: { Sera: '/portrait.png' }, adventureCompanion: { history: [{ role: 'user', content: 'Hi' }] },
                routerLookback: 24,
            },
        });
        multihog = new MultihogRepository(directories.root);
    });

    afterEach(() => {
        multihog?.close();
        chats?.close();
        app?.close();
        fs.rmSync(directories.root, { recursive: true, force: true });
    });

    test('migrates whole documents once into independently revisioned components', () => {
        const bootstrap = multihog.bootstrap(chat.chatId);
        expect(bootstrap.global.value).toEqual({ enabled: true, theme: 'night' });
        expect(bootstrap.campaign[MULTIHOG_COMPONENTS.TRACKER].value.currentMemo).toBe('The live memo');
        expect(bootstrap.campaign[MULTIHOG_COMPONENTS.MAP].value.dungeonReality).toEqual({ sites: { mine: {} } });
        expect(bootstrap.campaign[MULTIHOG_COMPONENTS.VISUAL].value.customPortraits).toEqual({ Sera: '/portrait.png' });
        expect(bootstrap.campaign[MULTIHOG_COMPONENTS.COMPANION].value.adventureCompanion.history).toHaveLength(1);
        expect(mergeCampaignComponents(bootstrap.campaign)).toMatchObject({ currentMemo: 'The live memo', routerLookback: 24 });
        expect(fs.existsSync(path.join(directories.root, 'backups', 'user-state', 'user-state-pre-stage-1d.sqlite3'))).toBe(true);
    });

    test('writes only one owning component and enforces optimistic revisions', () => {
        const before = multihog.bootstrap(chat.chatId);
        const result = multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: before.campaign[MULTIHOG_COMPONENTS.TRACKER].revision,
            mutationId: 'memo-change', operations: [{ type: 'set', path: 'currentMemo', value: 'Changed' }],
        });
        expect(result.value.currentMemo).toBe('Changed');
        expect(multihog.bootstrap(chat.chatId).campaign[MULTIHOG_COMPONENTS.MAP].revision)
            .toBe(before.campaign[MULTIHOG_COMPONENTS.MAP].revision);
        expect(() => multihog.commitComponent({
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: before.campaign[MULTIHOG_COMPONENTS.TRACKER].revision,
            mutationId: 'stale-change', operations: [{ type: 'set', path: 'currentMemo', value: 'Stale' }],
        })).toThrow(MultihogRevisionConflictError);
    });

    test('makes mutations idempotent and bounds append operations', () => {
        const request = {
            scope: 'campaign', scopeId: chat.chatId, component: MULTIHOG_COMPONENTS.TRACKER,
            expectedRevision: 1, mutationId: 'append-log',
            operations: [{ type: 'collection.append', path: 'npcRelationshipLog.Sera', value: { delta: 1 }, maxItems: 2 }],
        };
        const first = multihog.commitComponent(request);
        expect(multihog.commitComponent(request)).toMatchObject({ revision: first.revision, idempotent: true });
        expect(() => multihog.commitComponent({
            ...request, operations: [{ type: 'set', path: 'currentMemo', value: 'reuse' }],
        })).toThrow(MultihogMutationReuseError);
    });

    test('keeps the shared campaign registry exhaustive and duplicate-free', () => {
        expect(assertCampaignRegistryExhaustive(CAMPAIGN_STATE_KEYS)).toBe(true);
        expect(new Set(CAMPAIGN_STATE_KEYS).size).toBe(CAMPAIGN_STATE_KEYS.length);
    });
});
