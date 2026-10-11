import { describe, expect, test } from '@jest/globals';
import { normalizeLocationPath } from '../public/scripts/multihog/location-path.js';
import { resolveCurrentLocationPath, formatLocationBreadcrumb } from '../public/scripts/extensions/multihog/location-resolver.js';

describe('shared server/browser breadcrumb resolver', () => {
    test('imports and resolves without a browser, portrait runtime, or settings authority', () => {
        expect(typeof globalThis.SillyTavern).toBe('undefined');
        expect(normalizeLocationPath(' City:: Ward :: ')).toBe('City :: Ward');
        expect(normalizeLocationPath('')).toBe('');
        expect(normalizeLocationPath(null)).toBe('');
        expect(formatLocationBreadcrumb('City::Ward')).toBe('City › Ward');
    });
    test('retains exact, deepest suffix, and active leaf resolution without changing breadcrumbs', () => {
        const paths = ['City', 'City :: Ward', 'City :: Ward :: Court', 'Harbor :: Court'];
        expect(resolveCurrentLocationPath('City :: Ward :: Court', paths)).toBe('City :: Ward :: Court');
        expect(resolveCurrentLocationPath('City Ward Court', paths)).toBe('City :: Ward :: Court');
        expect(resolveCurrentLocationPath('Court', paths, { activeLocPaths: ['Harbor :: Court'] })).toBe('Harbor :: Court');
        expect(resolveCurrentLocationPath('Unknown Marsh', paths)).toBeNull();
        expect(resolveCurrentLocationPath('', paths)).toBeNull();
    });
});
