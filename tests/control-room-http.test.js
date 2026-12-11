import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { expect, test } from '@jest/globals';
import { setConfigFilePath } from '../src/util.js';
setConfigFilePath(path.resolve('../default/config.yaml'));
const { initializeAppStateRoot, closeAppStateRepository } = await import('../src/app-state/registry.js');
const { initializeChatStateRoot, closeChatStateRepository } = await import('../src/chat-state/registry.js');
const { initializeMultihogRoot, closeMultihogRepository } = await import('../src/multihog/registry.js');
const { closeLorebookRepository } = await import('../src/lorebooks/registry.js');
const { router } = await import('../src/endpoints/multihog.js');

test('Control Room HTTP actions acknowledge once and reject a stale review without changing state', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'control-room-http-'));
    const directories = { root, chats: path.join(root, 'chats'), groupChats: path.join(root, 'group chats'),
        groups: path.join(root, 'groups'), worlds: path.join(root, 'worlds'), openAI_Settings: path.join(root, 'OpenAI Settings') };
    Object.values(directories).forEach(directory => fs.mkdirSync(directory, { recursive: true }));
    let server;
    try {
        const appState = initializeAppStateRoot(root);
        const chats = initializeChatStateRoot(directories);
        const repo = initializeMultihogRoot(root, { directories, chats });
        const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Control Room', mutationId: 'create' });
        const app = express(); app.use(express.json());
        app.use((request, _response, next) => { request.user = { directories }; next(); });
        app.use('/api/multihog', router);
        server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
        const post = async (body, endpoint = 'control-room/commit') => {
            const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/${endpoint}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };
        fs.writeFileSync(path.join(directories.openAI_Settings, 'Careful.json'), JSON.stringify({ api_key_openai: 'PRESET_SECRET_SENTINEL' }));
        repo.saveGenerationProfile({ id: 'user-visible', name: 'Visible', provider: 'openai', config: { model: 'PRIVATE_MODEL_SENTINEL' }, secretRefs: {}, expectedRevision: 0, mutationId: 'catalog-profile' });
        const catalog = await post({ directory: '../not-a-request-path' }, 'connections/catalog');
        expect(catalog).toEqual({ status: 200, body: { profiles: [{ id: 'user-visible', name: 'Visible', revision: 1 }], completionPresets: ['Careful'] } });
        expect(JSON.stringify(catalog)).not.toMatch(/SENTINEL|secretRefs|config|provider/);
        const nativeDoc = appState.commitDocument({ type: 'native-settings', key: 'current', expectedRevision: 1, mutationId: 'native-http',
            value: { main_api: 'openai', oai_settings: { chat_completion_source: 'openai', openai_model: 'native-model' }, unrelated: 'NATIVE_PRIVATE_SENTINEL' } });
        expect((await post({}, 'profiles/native')).status).toBe(428);
        const captured = await post({ expectedRevision: nativeDoc.revision }, 'profiles/native');
        expect(captured.status).toBe(200); expect(captured.body.config.model).toBe('native-model');
        expect(JSON.stringify(captured)).not.toContain('NATIVE_PRIVATE_SENTINEL');
        const saveNative = { ...captured.body, id: 'native-captured', name: 'Native captured', expectedRevision: 0, mutationId: 'native-save-http' };
        const savedNative = await post(saveNative, 'profiles/save'); expect(savedNative.status).toBe(200);
        appState.commitDocument({ type: 'native-settings', key: 'current', value: {}, expectedRevision: nativeDoc.revision, mutationId: 'native-change-http' });
        expect(await post(saveNative, 'profiles/save')).toEqual(savedNative);
        expect((await post({ ...saveNative, id: 'another-native', mutationId: 'native-stale-http' }, 'profiles/save')).status).toBe(409);
        const input = { chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: 0, mutationId: 'toggle-loot',
            operations: [{ type: 'section-enabled', key: 'base:loot', enabled: false }] };
        const result = await post(input);
        expect(result.status).toBe(200);
        expect(result.body.ok).toBe(true);
        expect(await post(input)).toEqual(result);
        const committed = repo.getComponent('campaign', chat.chatId, 'campaign-config');
        expect(committed.value.syspromptModules.loot).toBe(false);
        const stale = await post({ ...input, mutationId: 'stale', operations: [{ type: 'section-enabled', key: 'base:loot', enabled: true }] });
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe('REVISION_CONFLICT');
        expect((await post({ operations: [] })).status).toBe(400);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config')).toEqual(committed);
        const policyInput = { ...input, expectedCampaignRevision: committed.revision, mutationId: 'quest-policy-http',
            operations: [{ type: 'quest-policy', key: 'questsDeadlines', enabled: false }] };
        const policy = await post(policyInput); expect(policy.status).toBe(200); expect(await post(policyInput)).toEqual(policy);
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.syspromptModules)
            .toMatchObject({ questsDeadlines: false, questsFrustration: false, loot: false });
        const cyoaInput = { chatId: chat.chatId, expectedChatRevision: chat.revision,
            expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision,
            mutationId: 'cyoa-http', operation: { type: 'settings', values: {
                buttonColor: '#112233', mechColor: '#223344', mechBgColor: '#445566', mechBgOpacity: 0.45, useXmlTag: false,
            } } };
        const cyoa = await post(cyoaInput, 'cyoa/commit'); expect(cyoa.status).toBe(200);
        expect(await post(cyoaInput, 'cyoa/commit')).toEqual(cyoa);
        expect((await post({ ...cyoaInput, mutationId: 'cyoa-stale' }, 'cyoa/commit')).status).toBe(409);
        expect((await post({ ...cyoaInput, mutationId: 'cyoa-invalid', operation: { type: 'settings', values: { presets: {} } } }, 'cyoa/commit')).status).toBe(400);
        expect(repo.getComponent('global', 'current', 'global-config').value.cyoaVisualConfig)
            .toMatchObject({ buttonColor: '#112233', mechColor: '#223344', mechBgColor: '#445566', mechBgOpacity: 0.45 });
        expect(repo.getComponent('campaign', chat.chatId, 'campaign-config').value.cyoaConfig.useXmlTag).toBe(false);
        const themeInput = { ...cyoaInput, expectedGlobalRevision: repo.getComponent('global', 'current', 'global-config').revision,
            expectedCampaignRevision: repo.getComponent('campaign', chat.chatId, 'campaign-config').revision,
            mutationId: 'map-theme-http', operation: { type: 'patch', values: { accent: '#123456' } } };
        const theme = await post(themeInput, 'map-theme/commit'); expect(theme.status).toBe(200);
        expect(await post(themeInput, 'map-theme/commit')).toEqual(theme);
        expect((await post({ ...themeInput, mutationId: 'theme-stale' }, 'map-theme/commit')).status).toBe(409);
        expect((await post({ ...themeInput, mutationId: 'theme-invalid', operation: { type: 'patch', values: { accent: 'red' } } }, 'map-theme/commit')).status).toBe(400);
        expect(repo.getComponent('global', 'current', 'global-config').value.mapTheme.accent).toBe('#123456');
        const globalBefore = repo.getComponent('global', 'current', 'global-config');
        const receiptCount = repo.database.prepare('SELECT COUNT(*) n FROM multihog_mutation_receipts').get().n;
        for (const field of ['customFields', 'customSyspromptLibrary', 'gameSystems', 'trackerModuleDatabase', 'syspromptSnippetDatabase', 'gameSystemDatabase', 'gameCartridges']) {
            for (const operation of [{ type: 'set', path: field, value: [] }, { type: 'set', path: `${field}.0.label`, value: 'Bypass' }, { type: 'delete', path: field }]) {
                const response = await fetch(`http://127.0.0.1:${server.address().port}/api/multihog/global/commit`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision: globalBefore.revision,
                        mutationId: `blocked-${field}-${operation.type}-${operation.path}`, operations: [{ type: 'set', path: 'debugMode', value: true }, operation] }),
                });
                expect(response.status).toBe(410);
                expect((await response.json()).code).toBe(field === 'gameCartridges' ? 'CARTRIDGE_INTENT_REQUIRED' : 'CATALOG_INTENT_REQUIRED');
            }
        }
        expect(repo.getComponent('global', 'current', 'global-config')).toEqual(globalBefore);
        expect(repo.database.prepare('SELECT COUNT(*) n FROM multihog_mutation_receipts').get().n).toBe(receiptCount);
        const invalidConnection = await post({ expectedRevision: globalBefore.revision, mutationId: 'invalid-connection-http',
            operations: [{ type: 'set', path: 'debugMode', value: true }, { type: 'set', path: 'connectionSource', value: 'ollama' }] }, 'global/commit');
        expect(invalidConnection.status).toBe(400); expect(invalidConnection.body.code).toBe('INVALID_CONNECTION_PREFERENCE');
        expect(repo.getComponent('global', 'current', 'global-config')).toEqual(globalBefore);
        expect(repo.database.prepare('PRAGMA quick_check').get().quick_check).toBe('ok');
    } finally {
        closeMultihogRepository(root); closeChatStateRepository(root); closeLorebookRepository(root); closeAppStateRepository(root);
        if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
        fs.rmSync(root, { recursive: true, force: true });
    }
});
