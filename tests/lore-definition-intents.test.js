import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { AppStateRepository } from '../src/app-state/repository.js';
import { MultihogRepository } from '../src/multihog/repository.js';
import { ChatStateRepository } from '../src/chat-state/repository.js';
import { LorebookRepository } from '../src/lorebooks/repository.js';
import { generationSettings } from '../src/multihog/generation-settings.js';

describe('owning Lorebook Agent category intents', () => {
    let root, app, repo, chats, lore;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-definitions-'));
        const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'), groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds') };
        Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
        app = new AppStateRepository(root); lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
        chats = new ChatStateRepository(directories, { importExisting: false, reconcileProjections: false }); repo = new MultihogRepository(root);
    });
    afterEach(() => { repo.close(); chats.close(); lore.close(); app.close(); fs.rmSync(root, { recursive: true, force: true }); });
    const write = (operation, expectedRevision = 0, mutationId = 'definition') => repo.commitLoreDefinition({ operation, expectedRevision, mutationId });
    const view = () => repo.getComponent('global', 'current', 'global-config');
    test('queued generation expands sparse categories without losing their factory tags, slots or other categories', () => {
        const run = { promptSnapshot: { components: { 'global-config': { value: { routerModules: { npc: { enabled: false } } } } } } };
        const settings = generationSettings(repo, run, []);
        expect(settings.routerModules.npc).toMatchObject({ enabled: false, tag: 'NPC', format: 'Name | Description | Keywords' });
        expect(settings.routerModules.loc.tag).toBe('LOC');
        expect(run.promptSnapshot.components['global-config'].value.routerModules).toEqual({ npc: { enabled: false } });
    });
    test('owns only the inspected field and rejects both whole and nested legacy writes', () => {
        for (const field of ['routerModules', 'routerModules.npc.enabled', 'routerCustomTags.0']) {
            expect(() => repo.commitComponent({ scope: 'global', scopeId: 'current', component: 'global-config', expectedRevision: 0,
                mutationId: field, operations: [{ type: 'set', path: field, value: [] }] })).toThrow(expect.objectContaining({ code: 'LORE_DEFINITION_INTENT_REQUIRED' }));
        }
        expect(write({ type: 'stock-set', id: 'npc', field: 'enabled', value: false })).toMatchObject({ revision: 1, affectedIds: ['stock:npc'] });
        expect(view().value.routerModules).toEqual({ npc: { enabled: false } });
    });
    test('reset drops prompt overrides while preserving the enabled choice, with sparse factory defaults', () => {
        write({ type: 'stock-set', id: 'npc', field: 'enabled', value: false });
        write({ type: 'stock-set', id: 'npc', field: 'instruction', value: 'Custom captain' }, 1, 'instruction');
        write({ type: 'stock-reset', id: 'npc' }, 2, 'reset');
        expect(view().value.routerModules).toEqual({ npc: { enabled: false } });
        write({ type: 'stock-set', id: 'npc', field: 'enabled', value: true }, 3, 'enable');
        expect(view().value).not.toHaveProperty('routerModules');
    });
    test('allocates unique codes, renames by inspected code, and never targets an array index', () => {
        write({ type: 'custom-create' }); write({ type: 'custom-create' }, 1, 'second');
        expect(view().value.routerCustomTags.map(row => row.tag)).toEqual(['NEW_TAG', 'NEW_TAG_2']);
        write({ type: 'custom-set', id: 'NEW_TAG', field: 'tag', value: 'SHIPS' }, 2, 'rename');
        expect(() => write({ type: 'custom-delete', id: 'NEW_TAG' }, 3, 'missing')).toThrow(expect.objectContaining({ code: 'LORE_DEFINITION_NOT_FOUND' }));
        expect(() => write({ type: 'custom-set', id: 'NEW_TAG_2', field: 'tag', value: 'SHIPS' }, 3, 'duplicate')).toThrow();
        expect(() => write({ type: 'custom-delete', id: 0 }, 3, 'index')).toThrow();
        write({ type: 'custom-delete', id: 'SHIPS' }, 3, 'delete');
        expect(view().value.routerCustomTags.map(row => row.tag)).toEqual(['NEW_TAG_2']);
    });
    test('invalid intents and stale revisions leave all payload and revisions unchanged', () => {
        const before = view();
        for (const operation of [{ type: 'custom-create', value: [] }, { type: 'stock-reset', id: 'world' },
            { type: 'stock-set', id: 'npc', field: 'format', value: 'Only one slot' }]) expect(() => write(operation)).toThrow();
        expect(() => write({ type: 'custom-create' }, 1)).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
        expect(view()).toEqual(before);
    });
    test('faults roll back; lost acknowledgement and restart retry one receipt without another revision', () => {
        const operation = { type: 'custom-create' };
        repo.testHooks.beforeCommit = () => { throw new Error('before commit'); };
        expect(() => write(operation)).toThrow('before commit'); expect(view().revision).toBe(0);
        delete repo.testHooks.beforeCommit;
        repo.testHooks.afterCommit = () => { throw new Error('lost ack'); };
        expect(() => write(operation)).toThrow('lost ack');
        repo.close(); repo = new MultihogRepository(root);
        expect(write(operation)).toMatchObject({ revision: 1, affectedIds: ['custom:NEW_TAG'] });
        expect(view().value.routerCustomTags).toHaveLength(1);
        expect(() => write({ type: 'stock-reset', id: 'npc' })).toThrow();
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    });
});
