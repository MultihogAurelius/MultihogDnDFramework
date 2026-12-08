import { parseEditableDungeonMapJson } from '../../public/scripts/extensions/multihog/dungeon-reality.js';
import { MAX_HOSTED_MAP_DEPTH } from '../../public/scripts/extensions/multihog/map-hosting.js';
import { MultihogStateError } from './errors.js';

/** Resolve exact immutable peer identities from the queued scope's inspected catalog. */
export function resolveArchitectInclusions(names, sites, { kind, existing, hostContext }) {
    if (!names.length) return [];
    const fail = message => { throw new MultihogStateError(message, 'MAP_ARCHITECT_INCLUSION_INVALID', 400); };
    if (kind !== 'SETTLEMENT' || existing || hostContext) {
        fail('include[] is valid only when creating a new standalone SETTLEMENT.');
    }
    const documents = Object.values(sites).map(record => {
        if (record.document && typeof record.document === 'object') {
            return { record, document: record.document };
        }
        const parsed = parseEditableDungeonMapJson(record.mapChunks?.[0], record.siteRoot);
        if (!parsed.ok) fail(`Mapped site "${record.siteRoot}" has invalid stored JSON: ${parsed.errors.join('; ')}`);
        return { record, document: parsed.document };
    });
    return names.map(name => {
        const matches = documents.filter(item => item.record.siteRoot === name);
        if (matches.length !== 1) fail(`include[] must identify one exact scoped map: "${name}".`);
        const { record, document } = matches[0];
        if (!['DUNGEON', 'INTERIOR'].includes(document.kind) || document.hostSite) {
            fail(`Included map "${name}" must be a standalone DUNGEON or INTERIOR.`);
        }
        // Adding the settlement adds one level to every existing descendant chain.
        for (const candidate of documents) {
            let cursor = candidate.document, depth = 1;
            const visited = new Set();
            while (cursor.hostSite) {
                if (visited.has(cursor.site)) fail('Included map hierarchy contains a cycle.');
                visited.add(cursor.site);
                const currentItem = documents.find(item => item.document === cursor);
                const parent = (currentItem?.record?.hostEntryId
                    ? documents.find(item => item.record?.entryId === currentItem.record.hostEntryId)
                    : null) || documents.find(item => item.document.site === cursor.hostSite);
                if (!parent) fail(`Mapped host "${cursor.hostSite}" is missing from the scope.`);
                cursor = parent.document;
                depth++;
            }
            if (cursor.site === document.site && depth + 1 > MAX_HOSTED_MAP_DEPTH) {
                fail(`Absorbing "${name}" would exceed the three mapped-level limit.`);
            }
        }
        return { site: name, kind: document.kind, assetKind: document.kind === 'INTERIOR' ? 'SUBINTERIOR' : 'SUBDUNGEON',
            entryId: record.entryId };
    });
}

export function architectInclusionPrompt(manifest) {
    if (!manifest.length) return '';
    return `\nINCLUDED EXISTING PEERS (LOCKED)\n${manifest.map(item =>
        `- ${item.site}: create exactly one ${item.assetKind} asset named exactly "${item.site}" in its settlement district.`).join('\n')}
Do not rename, omit, duplicate or change an included peer's kind. Runtime supplies host metadata.\n`;
}

export function architectInclusionErrors(document, manifest) {
    return manifest.flatMap(item => {
        const assets = (document.assets || []).filter(asset => asset.name === item.site);
        if (assets.length !== 1 || assets[0].kind !== item.assetKind) {
            return [{ code: 'INCLUDED_PEER_INVALID', path: '$.assets',
                hint: `Create exactly one ${item.assetKind} asset named "${item.site}".` }];
        }
        return [];
    });
}
