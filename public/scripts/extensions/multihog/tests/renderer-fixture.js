import { vi } from 'vitest';

// HTML unit tests supply their own component fixture. Store ownership/acknowledgement
// semantics are exercised separately by renderer-state and SQLite store tests.
vi.mock('../../../multihog/renderer-state.js', async importOriginal => {
    const actual = await importOriginal();
    const { rendererSettings } = await import('./renderer-fixture-state.js');
    const reader = actual.createRendererStateReader({
        identity: () => ({ state: 'loaded', chatId: 'render-fixture' }),
        read: (_component, { fields }) => ({ scopeId: 'render-fixture', value: Object.fromEntries(
            fields.map(field => [field, structuredClone(rendererSettings[field])])) }),
    });
    return { ...actual, readRendererConfiguration: fields => reader.configuration(fields), readOnboardingConfiguration: () => reader.onboarding(),
        readRendererVisual: () => reader.visual(),
        getBarBackground: (...args) => reader.barBackground(...args), getBarShowAsPercentage: id => reader.barPercentage(id),
        getBarAnimateChanges: (...args) => reader.barAnimation(...args) };
});
