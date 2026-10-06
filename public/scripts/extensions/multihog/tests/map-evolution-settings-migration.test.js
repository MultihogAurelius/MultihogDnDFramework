import { beforeEach, describe, expect, it } from 'vitest';

import { getSettings } from '../state-manager.js';
import { getRuntimeSettings } from '../src/state/sqlite-state-store.js';
import { hydrateRuntimeView } from '../src/state/state-hydration.js';

beforeEach(() => {
    const runtime = getRuntimeSettings();
    for (const key of Object.keys(runtime)) delete runtime[key];
    hydrateRuntimeView(runtime);
});

describe('Map Evolution queue settings', () => {
    it('uses the current factory queue size for a fresh state document', () => {
        expect(getSettings().mapEvolutionTickCount).toBe(2);
    });

    it('preserves a deliberate one-map count scope', () => {
        Object.assign(getRuntimeSettings(), {
            mapEvolutionTickScope: 'count',
            mapEvolutionTickCount: 1,
        });

        expect(getSettings().mapEvolutionTickCount).toBe(1);
    });
});
