import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

// Tests for the deprecated MacrosParser shim to ensure it continues to work
// with the macro engine.

test.describe('MacrosParser (legacy shim)', () => {
    test.beforeEach(testSetup.awaitST);

    test('should resolve macros via new engine', async ({ page }) => {
        const output = await page.evaluate(async () => {
            const { MacrosParser } = await import('./scripts/macros.js');
            const { substituteParams } = await import('./script.js');

            MacrosParser.registerMacro('engineParserTest', 'ENGINE_OK', 'Engine parser test');

            const result = substituteParams('Value: {{engineParserTest}}.', {});

            MacrosParser.unregisterMacro('engineParserTest');

            return result;
        });

        expect(output).toBe('Value: ENGINE_OK.');
    });
});
