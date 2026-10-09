import { describe, expect, it } from 'vitest';
import { isSkeletonEntry, isWorldReportEntry } from '../src/state/lore-entry-role.js';

describe('explicit lore entry roles', () => {
    it.each([null, {}, { book: 'Campaign_Skeleton' }, { extensions: { rpgSkeleton: 'true' } },
        { extensions: { rpgWorldProgression: [] } }, { extensions: { rpgWorldProgression: 'report' } }])
    ('does not infer a role from names, truthy strings or malformed metadata: %j', entry => {
        expect(isSkeletonEntry(entry)).toBe(false);
        expect(isWorldReportEntry(entry)).toBe(false);
    });

    it('agrees on normalized catalog roles and compatibility entry roles', () => {
        expect(isSkeletonEntry({ isSkeleton: true })).toBe(true);
        expect(isSkeletonEntry({ extensions: { rpgSkeleton: true } })).toBe(true);
        expect(isWorldReportEntry({ isWorldReport: true })).toBe(true);
        expect(isWorldReportEntry({ extensions: { rpgWorldProgression: {} } })).toBe(true);
        expect(isWorldReportEntry({ isSkeleton: true, isWorldReport: true })).toBe(false);
        expect(isWorldReportEntry({ extensions: { rpgSkeleton: true, rpgWorldProgression: {} } })).toBe(false);
    });
});
