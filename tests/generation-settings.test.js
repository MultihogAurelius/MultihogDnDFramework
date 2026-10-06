import fs from 'node:fs';
import { describe, expect, jest, test } from '@jest/globals';
import { generationSettings } from '../src/multihog/generation-settings.js';

describe('queued generation configuration', () => {
    test('uses frozen configuration and fresh owning state without reading live settings', () => {
        const run = { chatId: 'original-chat', promptSnapshot: { components: {
            'global-config': { revision: 4, value: { systemPromptTemplate: 'Frozen prompt', routerModules: { npc: { enabled: false } } } },
            'campaign-config': { revision: 2, value: { lorebookScopeId: 'original-scope' } },
            tracker: { value: { currentMemo: 'Old memo' } },
        } } };
        const repository = { getComponent: jest.fn((scope, chatId, component) => {
            expect(scope).toBe('campaign');
            expect(chatId).toBe('original-chat');
            expect(['tracker', 'scheduler', 'map']).toContain(component);
            return { value: component === 'tracker' ? { currentMemo: 'Committed Tracker output' }
                : component === 'scheduler' ? { routerLastRunChatLength: 8 } : { dungeonReality: { sites: {} } } };
        }) };
        const settings = generationSettings(repository, run, ['tracker', 'scheduler', 'map']);
        expect(settings).toMatchObject({ systemPromptTemplate: 'Frozen prompt', lorebookScopeId: 'original-scope',
            currentMemo: 'Committed Tracker output', routerLastRunChatLength: 8 });
        settings.routerModules.npc.enabled = true;
        expect(run.promptSnapshot.components['global-config'].value.routerModules.npc.enabled).toBe(false);
        expect(repository.getComponent).toHaveBeenCalledTimes(3);
    });

    test('an empty sparse snapshot uses defaults, never current configuration', () => {
        const repository = { getComponent: jest.fn() };
        expect(generationSettings(repository, { chatId: 'chat', promptSnapshot: { components: {} } }, [])
            .systemPromptTemplate).toBeTruthy();
        expect(repository.getComponent).not.toHaveBeenCalled();
    });

    test('missing or malformed snapshot fails closed and live config cannot be requested as state', () => {
        const repository = { getComponent: jest.fn() };
        for (const components of [undefined, null, [], { 'global-config': { value: 'bad' } }]) {
            expect(() => generationSettings(repository, { promptSnapshot: { components } }, []))
                .toThrow(expect.objectContaining({ code: 'GENERATION_CONFIGURATION_REQUIRED' }));
        }
        expect(() => generationSettings(repository, { promptSnapshot: { components: {} } }, ['campaign-config']))
            .toThrow('Live configuration cannot be read');
        expect(repository.getComponent).not.toHaveBeenCalled();
    });

    test.each(['state-tracker', 'map-updater', 'map-evolution', 'map-architect', 'lorebook-agent', 'world-progression'])
    ('%s executor uses queued configuration with no live configuration reads', executor => {
        const source = fs.readFileSync(new URL(`../src/multihog/${executor}-executor.js`, import.meta.url), 'utf8');
        expect(source).toContain('generationSettings(repository, run,');
        expect(source).not.toMatch(/getComponent\([^\n]*MULTIHOG_COMPONENTS\.(GLOBAL_CONFIG|CAMPAIGN_CONFIG)/);
    });
});
