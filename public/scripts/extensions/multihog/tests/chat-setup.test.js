import { describe, expect, it } from 'vitest';
import {
    applyChatSetup,
    buildDefaultSettings,
    captureChatSetupRecord,
    clearChatBoundActivations,
    getChatSetupItemScope,
    getChatSetupScopeOwner,
    removeChatSetupCatalogEntries,
    setChatSetupItemEnabled,
    setChatSetupItemScope,
    snapshotChatSetup,
    syncChatSetupCatalogs,
} from '../state-manager.js';

describe('per-chat Control Room and tracker setup', () => {
    it('keeps definitions global while activation remains per chat', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.customSyspromptLibrary = [{ id: 'grim', tag: 'tone', content: 'Grim', enabled: true }];
        settings.syspromptSectionOrder = ['lib:grim', 'narrative'];
        settings.customFields = [{ tag: 'SANITY', label: 'Sanity', enabled: true }];
        settings.modules.combat = false;
        settings.stockPrompts.combat = 'Custom combat';
        const chatA = snapshotChatSetup(settings);

        settings.customSyspromptLibrary[0].enabled = false;
        settings.customFields[0].enabled = false;
        const chatB = snapshotChatSetup(settings);

        expect(applyChatSetup(settings, chatA)).toBe(true);
        expect(settings.customSyspromptLibrary[0].content).toBe('Grim');
        expect(settings.customSyspromptLibrary[0].enabled).toBe(true);
        expect(settings.customFields[0].enabled).toBe(true);
        expect(settings.modules.combat).toBe(false);
        expect(settings.stockPrompts.combat).toBe('Custom combat');
        expect(Object.keys(chatA).sort()).toEqual(['customFieldStates', 'gameSystemStates', 'syspromptSnippetStates', 'version']);

        expect(applyChatSetup(settings, chatB)).toBe(true);
        expect(settings.customSyspromptLibrary[0].content).toBe('Grim');
        expect(settings.customSyspromptLibrary[0].enabled).toBe(false);
        expect(settings.customFields[0].enabled).toBe(false);
    });

    it('keeps campaign configuration when a legacy record carries a stale copy', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.rngEnabled = true;
        settings.diceFunctionTool = true;
        settings.narrativePacing = 'high_agency';
        settings.cyoaConfig = { ...settings.cyoaConfig, slots: [{ type: 'custom', text: 'Saved choice' }] };
        const legacy = {
            version: 3,
            customFieldStates: {},
            syspromptSnippetStates: {},
            gameSystemStates: {},
            rngEnabled: true,
            diceFunctionTool: false,
            narrativePacing: 'normal',
            cyoaConfig: { slots: [{ type: 'custom', text: 'Stale choice' }] },
        };

        expect(applyChatSetup(settings, legacy)).toBe(true);
        expect(settings.diceFunctionTool).toBe(true);
        expect(settings.narrativePacing).toBe('high_agency');
        expect(settings.cyoaConfig.slots[0].text).toBe('Saved choice');
        expect(legacy.diceFunctionTool).toBe(false);
        expect(legacy.cyoaConfig.slots[0].text).toBe('Stale choice');
        expect(legacy.version).toBe(3);
    });

    it('captures activation regardless of the obsolete setup bypass preference', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.customFields = [{ tag: 'SANITY', label: 'Sanity', enabled: true }];
        settings.chatSetupLinkEnabled = false;
        settings.setup = { version: 4, customFieldStates: { SANITY: false } };
        expect(captureChatSetupRecord(settings)).toBe(true);
        expect(settings.setup.customFieldStates).toEqual({ SANITY: true });

        settings.chatSetupLinkEnabled = true;
        expect(captureChatSetupRecord(settings)).toBe(true);
        expect(settings.setup.customFieldStates).toEqual({ SANITY: true });
    });

    it('does not use retired chatStates as a configuration source', () => {
        const settings = buildDefaultSettings();
        settings.cyoaConfig.buttonColor = '#abcdef';
        settings.chatStates = {
            alpha: {
                setup: {
                    cyoaConfig: {
                        slots: [{ type: 'custom', text: 'Alpha choice' }],
                        presets: { Alpha: [{ type: 'narrative' }] },
                        buttonColor: '#111111',
                    },
                },
            },
            beta: {
                setup: {
                    cyoaConfig: {
                        slots: [{ type: 'custom', text: 'Beta choice' }],
                        presets: { Beta: [{ type: 'narrative' }] },
                        buttonColor: '#222222',
                    },
                },
            },
        };

        expect(syncChatSetupCatalogs(settings)).toBe(true);
        expect(settings.cyoaConfig.buttonColor).toBe('#abcdef');
        expect(settings.chatStates.alpha.setup.cyoaConfig.slots[0].text).toBe('Alpha choice');
        expect(settings.chatStates.alpha.setup.cyoaConfig.presets).toHaveProperty('Alpha');
        expect(settings.chatStates.alpha.setup.cyoaConfig.buttonColor).toBe('#111111');
        expect(settings.chatStates.beta.setup.cyoaConfig.slots[0].text).toBe('Beta choice');
        expect(settings.chatStates.beta.setup.cyoaConfig.presets).toHaveProperty('Beta');
        expect(settings.chatStates.beta.setup.cyoaConfig.buttonColor).toBe('#222222');
    });

    it('leaves chat-bound items inactive when a campaign has no activation record', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.currentMemo = '[CHARACTER]Keep me[/CHARACTER]';
        settings.customFields = [{ tag: 'SANITY', label: 'Sanity', enabled: true }];
        settings.customSyspromptLibrary = [{ id: 'grim', tag: 'tone', content: 'Grim', enabled: true }];
        settings.modules.combat = false;
        snapshotChatSetup(settings);

        expect(applyChatSetup(settings, undefined)).toBe(true);

        expect(settings.currentMemo).toBe('[CHARACTER]Keep me[/CHARACTER]');
        expect(settings.customFields.map(field => [field.tag, field.enabled])).toEqual([['SANITY', false]]);
        expect(settings.customSyspromptLibrary.map(item => [item.id, item.enabled])).toEqual([['grim', false]]);
        expect(settings.modules.combat).toBe(false);
    });

    it('does not resurrect catalog definitions from retired chatStates', () => {
        const settings = buildDefaultSettings();
        settings.chatStates = {
            alpha: {
                setup: {
                    customFields: [{ tag: 'SANITY', label: 'Sanity', enabled: true }],
                    customSyspromptLibrary: [{ id: 'grim', tag: 'tone', content: 'Grim', enabled: true }],
                    gameSystems: [{ id: 'system-1', name: 'Sanity', enabled: true }],
                },
            },
        };

        expect(syncChatSetupCatalogs(settings)).toBe(true);
        expect(settings.trackerModuleDatabase).toEqual([]);
        expect(settings.syspromptSnippetDatabase).toEqual([]);
        expect(settings.gameSystemDatabase).toEqual([]);
        expect(settings.chatStates.alpha.setup.customFields[0].tag).toBe('SANITY');

        removeChatSetupCatalogEntries(settings, {
            customFieldTags: ['SANITY'],
            syspromptIds: ['grim'],
            gameSystemIds: ['system-1'],
        });
        expect(settings.trackerModuleDatabase).toEqual([]);
        expect(settings.syspromptSnippetDatabase).toEqual([]);
        expect(settings.gameSystemDatabase).toEqual([]);
        expect(settings.chatStates.alpha.setup.customFields[0].tag).toBe('SANITY');
    });

    it('updates catalog definitions when an existing live item is edited', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.customFields = [{ tag: 'SANITY', label: 'Sanity', prompt: 'Old tracker prompt', enabled: true }];
        settings.customSyspromptLibrary = [{ id: 'grim', tag: 'tone', content: 'Old snippet', enabled: true }];
        syncChatSetupCatalogs(settings);

        settings.customFields[0].prompt = 'Revised tracker prompt';
        settings.customSyspromptLibrary[0].content = 'Revised snippet';
        syncChatSetupCatalogs(settings);

        expect(settings.trackerModuleDatabase[0].prompt).toBe('Revised tracker prompt');
        expect(settings.syspromptSnippetDatabase[0].content).toBe('Revised snippet');
    });

    it('keeps Global activation outside chat snapshots', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.customFields = [{
            tag: 'WEATHER',
            label: 'Weather',
            enabled: true,
            scope: 'global',
        }];
        settings.customSyspromptLibrary = [{
            id: 'weather-rules',
            tag: 'weather_rules',
            content: 'Track the weather.',
            enabled: true,
            scope: 'global',
        }];

        const chatA = snapshotChatSetup(settings);
        expect(chatA.customFieldStates).not.toHaveProperty('WEATHER');
        expect(chatA.syspromptSnippetStates).not.toHaveProperty('weather-rules');

        setChatSetupItemEnabled(settings, 'customField', settings.customFields[0], false);
        setChatSetupItemEnabled(settings, 'syspromptSnippet', settings.customSyspromptLibrary[0], false);
        syncChatSetupCatalogs(settings);
        expect(applyChatSetup(settings, chatA)).toBe(true);
        expect(settings.customFields[0].enabled).toBe(false);
        expect(settings.customSyspromptLibrary[0].enabled).toBe(false);

        setChatSetupItemEnabled(settings, 'customField', settings.customFields[0], true);
        setChatSetupItemEnabled(settings, 'syspromptSnippet', settings.customSyspromptLibrary[0], true);
        syncChatSetupCatalogs(settings);
        applyChatSetup(settings, null);
        expect(settings.customFields[0].enabled).toBe(true);
        expect(settings.customSyspromptLibrary[0].enabled).toBe(true);
    });

    it('combines shared Global state with per-chat activation', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.customFields = [
            { tag: 'SANITY', label: 'Sanity', enabled: true, scope: 'chat' },
            { tag: 'WEATHER', label: 'Weather', enabled: true, scope: 'global' },
        ];
        const chatA = snapshotChatSetup(settings);

        setChatSetupItemEnabled(settings, 'customField', settings.customFields[0], false);
        setChatSetupItemEnabled(settings, 'customField', settings.customFields[1], false);
        snapshotChatSetup(settings);

        applyChatSetup(settings, chatA);
        expect(settings.customFields.find(item => item.tag === 'SANITY')?.enabled).toBe(true);
        expect(settings.customFields.find(item => item.tag === 'WEATHER')?.enabled).toBe(false);
    });

    it('clears chat-bound activations for an unseen chat while keeping GLOBAL and Narrator config', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.narrativePacing = 'high_agency';
        settings.syspromptModules = { ...settings.syspromptModules, loot: false, CYOA_mode: true };
        settings.gameSystems = [
            {
                id: 'stress-system',
                name: 'Stress',
                enabled: true,
                scope: 'chat',
                customFieldTag: 'STRESS',
                syspromptLibraryId: 'stress-rules',
            },
            {
                id: 'weather-system',
                name: 'Weather',
                enabled: true,
                scope: 'global',
                customFieldTag: 'WEATHER',
                syspromptLibraryId: 'weather-rules',
            },
        ];
        settings.customFields = [
            { tag: 'STRESS', label: 'Stress', enabled: true, scope: 'chat', origin: 'wizard' },
            { tag: 'WEATHER', label: 'Weather', enabled: true, scope: 'global', origin: 'wizard' },
            { tag: 'SANITY', label: 'Sanity', enabled: true, scope: 'chat' },
        ];
        settings.customSyspromptLibrary = [
            { id: 'stress-rules', tag: 'stress_rules', content: 'Apply stress.', enabled: true, scope: 'chat', origin: 'wizard' },
            { id: 'weather-rules', tag: 'weather_rules', content: 'Track weather.', enabled: true, scope: 'global', origin: 'wizard' },
            { id: 'grim', tag: 'tone', content: 'Grim', enabled: true, scope: 'chat' },
        ];
        syncChatSetupCatalogs(settings);

        expect(clearChatBoundActivations(settings)).toBe(true);

        expect(settings.narrativePacing).toBe('high_agency');
        expect(settings.syspromptModules.loot).toBe(false);
        expect(settings.syspromptModules.CYOA_mode).toBe(true);

        expect(settings.gameSystems.find(gs => gs.id === 'stress-system')?.enabled).toBe(false);
        expect(settings.customFields.find(f => f.tag === 'STRESS')?.enabled).toBe(false);
        expect(settings.customSyspromptLibrary.find(s => s.id === 'stress-rules')?.enabled).toBe(false);
        expect(settings.customFields.find(f => f.tag === 'SANITY')?.enabled).toBe(false);
        expect(settings.customSyspromptLibrary.find(s => s.id === 'grim')?.enabled).toBe(false);

        expect(settings.gameSystems.find(gs => gs.id === 'weather-system')?.enabled).toBe(true);
        expect(settings.customFields.find(f => f.tag === 'WEATHER')?.enabled).toBe(true);
        expect(settings.customSyspromptLibrary.find(s => s.id === 'weather-rules')?.enabled).toBe(true);
    });

    it('makes a Wizard Game System authoritative for both linked children', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.gameSystems = [{
            id: 'stress-system',
            name: 'Stress',
            enabled: true,
            scope: 'global',
            customFieldTag: 'STRESS',
            syspromptLibraryId: 'stress-rules',
        }];
        settings.customFields = [{
            tag: 'STRESS',
            label: 'Stress',
            enabled: false,
            scope: 'chat',
            origin: 'wizard',
        }];
        settings.customSyspromptLibrary = [{
            id: 'stress-rules',
            tag: 'stress_rules',
            content: 'Apply stress.',
            enabled: false,
            scope: 'chat',
            origin: 'wizard',
        }];

        const setup = snapshotChatSetup(settings);
        const gameSystem = settings.gameSystems[0];
        const field = settings.customFields[0];
        const snippet = settings.customSyspromptLibrary[0];
        expect(getChatSetupScopeOwner(settings, 'customField', field)).toBe(gameSystem);
        expect(getChatSetupItemScope(settings, 'customField', field)).toBe('global');
        expect(field.enabled).toBe(true);
        expect(snippet.enabled).toBe(true);
        expect(setup.gameSystemStates).not.toHaveProperty('stress-system');
        expect(setup.customFieldStates).not.toHaveProperty('STRESS');
        expect(setup.syspromptSnippetStates).not.toHaveProperty('stress-rules');

        setChatSetupItemEnabled(settings, 'syspromptSnippet', snippet, false);
        expect(gameSystem.enabled).toBe(false);
        expect(field.enabled).toBe(false);
        expect(snippet.enabled).toBe(false);

        setChatSetupItemScope(settings, 'customField', field, 'chat');
        expect(gameSystem.scope).toBe('chat');
        expect(field.scope).toBe('chat');
        expect(snippet.scope).toBe('chat');
    });

    it('applies the first scope change even when a newly rendered row holds a pre-sync object', () => {
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.customFields = [{
            tag: 'MORALE',
            label: 'Morale',
            enabled: true,
            scope: 'chat',
        }];

        const renderedFieldReference = settings.customFields[0];
        syncChatSetupCatalogs(settings);
        expect(settings.customFields[0]).not.toBe(renderedFieldReference);

        setChatSetupItemScope(settings, 'customField', renderedFieldReference, 'global');
        expect(settings.customFields[0].scope).toBe('global');

        syncChatSetupCatalogs(settings);
        expect(settings.trackerModuleDatabase[0].scope).toBe('global');
        expect(settings.trackerModuleDatabase[0].globalEnabled).toBe(true);
    });

    it('rename after catalog sync must mutate the live field — orphan+remove deletes the module', () => {
        // Reproduces Custom Module Editor + alt-tab: syncChatSetupCatalogs reclones
        // customFields, so a closed-over editor reference becomes an orphan. Mutating
        // the orphan then removeChatSetupCatalogEntries(oldTag) strips the live entry.
        const settings = buildDefaultSettings();
        syncChatSetupCatalogs(settings);
        settings.customFields = [{
            tag: 'FOO',
            label: 'Foo',
            prompt: 'track foo',
            template: 'Foo: 1',
            enabled: true,
        }];
        settings.blockOrder = ['CHARACTER', 'FOO'];
        syncChatSetupCatalogs(settings);

        const orphan = settings.customFields[0];
        syncChatSetupCatalogs(settings); // alt-tab / saveSettings flush
        expect(settings.customFields[0]).not.toBe(orphan);

        // Broken path (pre-fix): mutate orphan, then prune FOO from live catalogs.
        orphan.tag = 'BAR';
        orphan.prompt = 'revised';
        removeChatSetupCatalogEntries(settings, { customFieldTags: ['FOO'] });
        expect(settings.customFields.map(f => f.tag)).toEqual([]);

        // Correct path: re-resolve by opened tag, rename live object, then prune.
        settings.customFields = [{
            tag: 'FOO',
            label: 'Foo',
            prompt: 'track foo',
            template: 'Foo: 1',
            enabled: true,
        }];
        settings.blockOrder = ['CHARACTER', 'FOO'];
        syncChatSetupCatalogs(settings);
        const openedTag = 'FOO';
        syncChatSetupCatalogs(settings);
        const liveIndex = settings.customFields.findIndex(f => f.tag === openedTag);
        const liveField = settings.customFields[liveIndex];
        liveField.tag = 'BAR';
        liveField.prompt = 'revised';
        removeChatSetupCatalogEntries(settings, { customFieldTags: ['FOO'] });
        expect(settings.customFields.map(f => f.tag)).toEqual(['BAR']);
        expect(settings.customFields[0].prompt).toBe('revised');
        syncChatSetupCatalogs(settings);
        expect(settings.trackerModuleDatabase.map(f => f.tag)).toEqual(['BAR']);
        expect(settings.trackerModuleDatabase[0].prompt).toBe('revised');
    });

    it('applyChatSetup does not mutate frozen catalog databases while aligning wizard scopes', () => {
        const deepFreeze = value => {
            if (value && typeof value === 'object' && !Object.isFrozen(value)) {
                for (const child of Object.values(value)) deepFreeze(child);
                Object.freeze(value);
            }
            return value;
        };
        const settings = {
            gameSystemDatabase: deepFreeze([{
                id: 'stress-system',
                name: 'Stress',
                scope: 'global',
                globalEnabled: true,
                customFieldTag: 'STRESS',
                syspromptLibraryId: 'stress-rules',
            }]),
            trackerModuleDatabase: deepFreeze([{
                tag: 'STRESS',
                label: 'Stress',
                scope: 'chat',
                origin: 'wizard',
            }]),
            syspromptSnippetDatabase: deepFreeze([{
                id: 'stress-rules',
                tag: 'stress_rules',
                content: 'Apply stress.',
                scope: 'chat',
                origin: 'wizard',
            }]),
        };

        expect(applyChatSetup(settings, {})).toBe(true);
        expect(settings.gameSystems[0]).toMatchObject({ id: 'stress-system', scope: 'global', enabled: true });
        expect(settings.customFields[0]).toMatchObject({ tag: 'STRESS', scope: 'global', enabled: true, _chatSetupMember: true });
        expect(settings.customSyspromptLibrary[0]).toMatchObject({ id: 'stress-rules', scope: 'global', enabled: true, _chatSetupMember: true });
    });
});
