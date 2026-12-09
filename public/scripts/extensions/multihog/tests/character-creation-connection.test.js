import './renderer-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { testExtensionSettings } from './setup.js';

vi.mock('../portrait-storage.js', () => ({
    lookupCustomPortraitSrc: () => '',
}));

import { renderMemoAsCards } from '../renderer.js';
import {
    getCharacterCreationConnectionSettings,
} from '../character-creation-connection.js';

describe('shared Character Creation connection', () => {
    it('keeps a shortcut on onboarding and centralizes the shared controls in settings', () => {
        for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
        const html = renderMemoAsCards('', null, {});
        const settingsHtml = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');

        expect(html).toContain('Character Creation Connection');
        expect(html).toContain('Shared by Character Creator, Instant Action, and Other Ways to Begin');
        expect(html).toContain('rt-open-character-creation-connection-settings');
        expect(html).toContain('Connections &amp; Models');
        [
            'rt-character-creation-connection-source',
            'rt-character-creation-connection-profile',
            'rt-character-creation-completion-preset',
        ].forEach(id => {
            expect(settingsHtml).toContain(`id="${id}"`);
            expect(html).not.toContain(`id="${id}"`);
        });

        expect(html.indexOf('Character Creation Connection')).toBeGreaterThan(html.indexOf('Narrator Configuration'));
        const narratorStart = html.indexOf('<div class="rt-onboarding-secondary rt-onboarding-drawer rt-onboarding-narrator-drawer">');
        const shortcutStart = html.indexOf('<div class="rt-onboarding-connection-shortcut"');
        const narratorMarkup = html.slice(narratorStart, shortcutStart);
        expect((narratorMarkup.match(/<div\b/g) || []).length).toBe((narratorMarkup.match(/<\/div>/g) || []).length);
        expect(settingsHtml).toContain('rt-character-creation-connection-controls');
    });

    it('maps the shared settings into the LLM request shape', () => {
        expect(getCharacterCreationConnectionSettings({
            characterCreationConnectionSource: 'profile',
            characterCreationConnectionProfileId: 'creator-profile',
            characterCreationCompletionPresetId: 'creator-preset',
            maxTokens: 1234,
            debugMode: true,
        })).toEqual({
            connectionSource: 'profile',
            connectionProfileId: 'creator-profile',
            completionPresetId: 'creator-preset',
            maxTokens: 1234,
            debugMode: true,
        });
    });

    it('stores SQLite profile IDs without name migration or extension ownership', () => {
        const source = readFileSync(new URL('../character-creation-connection.js', import.meta.url), 'utf8');
        expect(source).toContain("readStateComponent('global-config', { fields: CONNECTION_FIELDS })");
        expect(source).not.toContain('addEventListener');
        const controls = readFileSync(new URL('../../../multihog/connection-controls.js', import.meta.url), 'utf8');
        expect(controls).toContain('AGENT_CONNECTION_SETUPS.map'); expect(controls).toContain('owner.set(key, value)');
        expect(source).not.toContain('getSettings(');
        expect(source).not.toContain('saveSettings(');
        expect(source).not.toContain('connectionManager');
    });

    it('routes Character Creator, Instant Action, and Other Ways through the shared overlay', () => {
        const creator = readFileSync(new URL('../character-creator.js', import.meta.url), 'utf8');
        const cards = readFileSync(new URL('../src/ui/panel/card-events.js', import.meta.url), 'utf8');
        const actions = readFileSync(new URL('../../../multihog/tracker-actions.js', import.meta.url), 'utf8');

        expect(creator.match(/connectionSettings: getCharacterCreationConnectionSettings\(\)/g)?.length).toBeGreaterThanOrEqual(3);
        expect(cards.match(/connectionSettings: getCharacterCreationConnectionSettings\(\)/g)?.length).toBe(2);
        expect(actions).toContain("runManualTracker({ mode: 'direct'");
        expect(actions).toContain('}, options.connectionSettings)');
    });
});
