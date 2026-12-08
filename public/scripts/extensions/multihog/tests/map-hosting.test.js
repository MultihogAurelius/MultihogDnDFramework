import { describe, expect, it } from 'vitest';
import { buildHostedPeerBrief, buildHostedPeerSitePath, promoteHostedPeerAsset, stampHostedPeerDocument } from '../map-hosting.js';

const host = {
    version: 3,
    site: 'Rustport',
    kind: 'SETTLEMENT',
    areas: [{
        id: 'dock-ward',
        name: 'Dock Ward',
        geometry: ['Warehouse piers smell of brine.'],
        connections: [],
    }],
    assets: [],
};

const asset = {
    id: 'flooded-sewers',
    kind: 'SUBDUNGEON',
    name: 'Flooded Sewers',
    location: 'dock-ward',
};

describe('nested map hosting', () => {
    it('derives the canonical nested Locations path from host, district, and exact asset name', () => {
        expect(buildHostedPeerSitePath(host, asset)).toBe('Rustport :: Dock Ward :: Flooded Sewers');
    });

    it('derives a recursive child path from an INTERIOR parent cell', () => {
        const interior = {
            version: 3,
            site: 'Malarkey :: Old Ward :: Malarkey Monument',
            kind: 'INTERIOR',
            areas: [{ id: 'cellar-crypt', name: 'Cellar Crypt', geometry: ['A low stone vault.'], connections: [] }],
            assets: [],
        };
        const child = { id: 'crypt-dungeon', kind: 'SUBDUNGEON', name: 'Cellar Crypt Dungeon', location: 'cellar-crypt' };
        expect(buildHostedPeerSitePath(interior, child)).toBe(
            'Malarkey :: Old Ward :: Malarkey Monument :: Cellar Crypt :: Cellar Crypt Dungeon',
        );
        expect(stampHostedPeerDocument({ version: 3, site: child.name, kind: 'DUNGEON', areas: [], assets: [] }, interior, child))
            .toMatchObject({ hostSite: interior.site, kind: 'DUNGEON' });
    });

    it('derives the exact deterministic host brief from the first district geometry fact', () => {
        expect(buildHostedPeerBrief(host, asset)).toBe(
            'Contained in Rustport, Dock Ward. Warehouse piers smell of brine. Exit returns to Dock Ward in Rustport.',
        );
    });

    it('promotes an existing BUILDING asset to SUBDUNGEON and stamps peers without mutating the peer', () => {
        const hostWithAsset = {
            ...host,
            assets: [{ id: 'sewers', kind: 'BUILDING', name: 'Flooded Sewers', location: 'dock-ward', state: 'LOCKED' }],
        };
        const promoted = promoteHostedPeerAsset(hostWithAsset, 'Flooded Sewers', 'SUBDUNGEON', 'dock-ward', 'Brine sewers.');
        expect(promoted.kind).toBe('SUBDUNGEON');
        expect(hostWithAsset.assets[0].kind).toBe('SUBDUNGEON');

        const peer = { version: 3, site: 'Flooded Sewers', kind: 'DUNGEON', areas: [], assets: [] };
        expect(stampHostedPeerDocument(peer, host, asset)).toMatchObject({
            kind: 'DUNGEON',
            hostSite: 'Rustport',
            hostBrief: buildHostedPeerBrief(host, asset),
        });
        expect(peer.hostSite).toBeUndefined();

        expect(() => stampHostedPeerDocument({ ...peer, kind: 'SETTLEMENT' }, host, asset))
            .toThrow(/must be DUNGEON or INTERIOR/);
        expect(() => stampHostedPeerDocument({ ...peer, hostSite: 'Other City' }, host, asset))
            .toThrow(/already hosted inside "Other City"/);
    });
});
