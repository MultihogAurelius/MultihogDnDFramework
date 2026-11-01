import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { SCAN_ROOTS, productionFiles } from './runtime-coupling-scan.js';

it('does not expose or call retired whole-view snapshot saving APIs in any first-party runtime', () => {
    const retired = /\b(?:getRuntimeSettings|applyCampaignState|splitRuntimeState|saveSettingsFieldsDebounced|saveSettingsFields|saveGlobalFields|saveCampaignFields|pendingOwnedFields|ownedFieldTimer)\b/;
    const offenders = SCAN_ROOTS.flatMap(productionFiles).flatMap(file => retired.test(readFileSync(file, 'utf8')) ? [file] : []);
    expect(offenders).toEqual([]);
});
