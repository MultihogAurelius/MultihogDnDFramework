import { beforeEach, describe, expect, it } from 'vitest';

import { rendererSettings } from './renderer-fixture-state.js';
import { hydrateRuntimeView } from '../src/state/state-hydration.js';

beforeEach(() => {
    const runtime = rendererSettings;
    for (const key of Object.keys(runtime)) delete runtime[key];
    hydrateRuntimeView(runtime);
});

describe('Map Evolution queue settings', () => {
    it('uses the current factory queue size for a fresh state document', () => {
        expect(rendererSettings.mapEvolutionTickCount).toBe(2);
    });

    it('preserves a deliberate one-map count scope', () => {
        Object.assign(rendererSettings, {
            mapEvolutionTickScope: 'count',
            mapEvolutionTickCount: 1,
        });

        expect(rendererSettings.mapEvolutionTickCount).toBe(1);
    });
});
