import { beforeEach, describe, expect, it } from 'vitest';

import { getSettings, MODULE_NAME } from '../state-manager.js';
import { testExtensionSettings } from './setup.js';

beforeEach(() => {
    for (const key of Object.keys(testExtensionSettings)) delete testExtensionSettings[key];
});

describe('Map Evolution queue settings migration', () => {
    it('migrates the previously unused all-scope count of one to the new default', () => {
        testExtensionSettings[MODULE_NAME] = {
            settingsVersion: '2026.8.79',
            mapEvolutionTickScope: 'all',
            mapEvolutionTickCount: 1,
        };

        expect(getSettings().mapEvolutionTickCount).toBe(2);
    });

    it('preserves a deliberate one-map count scope', () => {
        testExtensionSettings[MODULE_NAME] = {
            settingsVersion: '2026.8.79',
            mapEvolutionTickScope: 'count',
            mapEvolutionTickCount: 1,
        };

        expect(getSettings().mapEvolutionTickCount).toBe(1);
    });
});
