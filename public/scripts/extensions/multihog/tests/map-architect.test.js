import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { parseMapArchitectResponse } from '../map-architect-parser.js';
import {
    MAP_ARCHITECT_ASSETS_JSON_SCHEMA,
    MAP_ARCHITECT_BRIEF_JSON_SCHEMA,
    MAP_ARCHITECT_JSON_SCHEMA,
    MAP_ARCHITECT_TOPOLOGY_JSON_SCHEMA,
} from '../map-architect-schema.js';
import {
    DEFAULT_MAP_ARCHITECT_BRIEF_SYSTEM_PROMPT,
    DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT,
    DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT,
} from '../map-architect-prompt.js';
import { resolveHostedCreationContext } from '../map-hosting-context.js';

function mappedRecord(siteRoot, entryId, kind, areas, hostSite = '') {
    return {
        siteRoot,
        entryId,
        mapChunks: [JSON.stringify({
            version: 3,
            site: siteRoot,
            kind,
            ...(hostSite ? { hostSite, hostBrief: `Contained in ${hostSite}.` } : {}),
            areas,
            assets: [],
        })],
    };
}

describe('Map Architect component', () => {
    it('resolves an explicit offsite AREA attachment on an INTERIOR without a BUILDING', () => {
        const monument = mappedRecord('Malarkey Monument', 'Book::1', 'INTERIOR', [
            { id: 'ritual-workroom', name: 'Ritual Workroom', knowledge: 'VISITED', geometry: [], connections: [] },
            { id: 'cellar-crypt', name: 'Cellar Crypt', knowledge: 'VISITED', geometry: [], connections: [] },
        ]);
        const context = resolveHostedCreationContext(
            { sites: { monument } },
            'Faraway Coast, Harbor',
            {
                site: 'Cellar Crypt Dungeon',
                kind: 'DUNGEON',
                prompt: 'A very detailed funerary complex design with history and encounter guidance.',
                briefDescription: 'A sealed funerary complex.',
                attachTo: { site: 'Malarkey Monument', cell: 'Cellar Crypt' },
            },
        );
        expect(context).toMatchObject({
            hostSite: 'Malarkey Monument',
            hostAreaId: 'cellar-crypt',
            peerSite: 'Malarkey Monument :: Cellar Crypt :: Cellar Crypt Dungeon',
            expectedAssetKind: 'SUBDUNGEON',
            briefDescription: 'A sealed funerary complex.',
            explicit: true,
            peerDepth: 2,
        });
        expect(context.promptContext).toContain('PARENT MAP CELL (LOCKED CONTEXT)');
        expect(context.promptContext).toContain('Target cell: Cellar Crypt [cellar-crypt]');
        expect(context.promptContext).toContain('Do not duplicate parent-cell occupants or props');
        expect(context.topologyPromptContext).toContain('PARENT MAP CELL (LOCKED STRUCTURAL CONTEXT)');
        expect(context.topologyPromptContext).toContain('Target cell: Cellar Crypt [cellar-crypt]');
        expect(context.topologyPromptContext).not.toMatch(/asset/i);
    });

    it('keeps similar attachment cell names distinct and returns exact choices', () => {
        const monument = mappedRecord('Malarkey Monument', 'Book::1', 'INTERIOR', [
            { id: 'cellar-crypt', name: 'Cellar Crypt', knowledge: 'VISITED', geometry: [], connections: [] },
        ]);
        expect(() => resolveHostedCreationContext(
            { sites: { monument } },
            '',
            {
                site: 'Lower Vault',
                kind: 'DUNGEON',
                premise: 'Hidden vault.',
                attachTo: { site: 'Malarkey Monument', cell: 'Cellar Crypt Dungeon' },
            },
        )).toThrow(/Available cells: Cellar Crypt/);
    });

    it('allows three mapped levels and rejects a fourth', () => {
        const root = mappedRecord('Malarkey', 'Book::1', 'SETTLEMENT', [
            { id: 'old-ward', name: 'Old Ward', knowledge: 'VISITED', geometry: [], connections: [] },
        ]);
        const monument = mappedRecord(
            'Malarkey :: Old Ward :: Monument',
            'Book::2',
            'INTERIOR',
            [{ id: 'cellar', name: 'Cellar', knowledge: 'VISITED', geometry: [], connections: [] }],
            'Malarkey',
        );
        const crypt = mappedRecord(
            'Malarkey :: Old Ward :: Monument :: Cellar :: Crypt Dungeon',
            'Book::3',
            'DUNGEON',
            [{ id: 'western-seal', name: 'Western Seal', knowledge: 'VISITED', geometry: [], connections: [] }],
            'Malarkey :: Old Ward :: Monument',
        );
        const sites = { root, monument, crypt };
        expect(resolveHostedCreationContext({ sites: { root, monument } }, '', {
            site: 'Crypt Dungeon',
            kind: 'DUNGEON',
            premise: 'Nested crypt.',
            attachTo: { site: monument.siteRoot, cell: 'Cellar' },
        }).peerDepth).toBe(3);
        expect(() => resolveHostedCreationContext({ sites }, '', {
            site: 'Buried Sanctum',
            kind: 'INTERIOR',
            premise: 'Too deep.',
            attachTo: { site: crypt.siteRoot, cell: 'Western Seal' },
        })).toThrow(/limited to 3 mapped levels/);
    });
    it('reads reference context only in the server executor', () => {
        const brief = readFileSync(new URL('../../../../../src/multihog/map-architect-brief.js', import.meta.url), 'utf8');
        expect(brief).toContain('architectReferenceContext');
        expect(brief).toContain('referenceBookIds');
        expect(brief).toContain('characterReferences');
        expect(brief).toContain('checksum');
    });

    it('recovers a valid JSON object from a fenced response', () => {
        const result = parseMapArchitectResponse('```json\n{"version":3,"site":"Crypt","areas":[],"assets":[]}\n```');
        expect(result.error).toBeNull();
        expect(result.value.site).toBe('Crypt');
    });

    it('reports malformed JSON so it can be fed into a correction pass', () => {
        const result = parseMapArchitectResponse('{"version":3,"areas":[');
        expect(result.value).toBeNull();
        expect(result.error).toMatch(/incomplete|Invalid JSON/i);
    });

    it('defaults Map Architect max output tokens to 25000 without capping below that', () => {
        const defaults = readFileSync(new URL('../src/state/defaults.js', import.meta.url), 'utf8');
        const architect = readFileSync(new URL('../../../../script.js', import.meta.url), 'utf8');
        const controls = readFileSync(new URL('../../../multihog/native-agent-configuration.js', import.meta.url), 'utf8');
        const settingsMarkup = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        expect(defaults).toContain('mapArchitectMaxTokens: 25000');
        const routing = readFileSync(new URL('../../../multihog/generation-configuration.js', import.meta.url), 'utf8');
        expect(routing).toContain("'map-architect': ['mapArchitectMaxTokens', 1000, 25000]");
        expect(architect).toContain("readFirstPartyAgentConnection('map-architect')");
        expect(architect).toContain("profileKey: 'manual-map-architect'");
        expect(controls).toContain("'mapArchitectMaxTokens', 'number', 1000, 32000, 25000");
        expect(controls).not.toContain('getSettings');
        expect(settingsMarkup).toMatch(/id="rpg_map_architect_max_tokens"[^>]*max="32000"/);
        expect(settingsMarkup).toContain('<b>Persistent Maps</b>');
        expect(settingsMarkup).toContain('<b>Map Architect</b>');
        expect(settingsMarkup).not.toContain('<b>Architect Prompt</b>');
        expect(defaults).not.toContain('mapArchitectMaxTokens: 6000');
        expect(controls).not.toContain("'mapArchitectMaxTokens', 'number', 1000, 32000, 6000");
        const settingsSource = readFileSync(new URL('../src/state/state-hydration.js', import.meta.url), 'utf8');
        expect(settingsSource).not.toContain('mapArchitectMaxTokensFloored');
        expect(settingsSource).not.toContain('architectTokens < 25000');
        expect(defaults).not.toContain('mapArchitectMaxTokensFloored');
        expect(defaults).not.toContain('keywordOverflowMigratedTo6');
        expect(defaults).not.toContain('maxActiveKeysMigratedTo12');
    });

    it('uses durable server jobs rather than browser models or narrator registration', () => {
        const hooks = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
        const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        const executor = readFileSync(new URL('../../../../../src/multihog/map-architect-executor.js', import.meta.url), 'utf8');
        const actions = readFileSync(new URL('../../../multihog/architect-actions.js', import.meta.url), 'utf8');
        expect(existsSync(new URL('../map-architect.js', import.meta.url))).toBe(false);
        expect(existsSync(new URL('../map-architect-context.js', import.meta.url))).toBe(false);
        expect(hooks).not.toContain('registerMapArchitectTool');
        expect(entry).not.toContain('runMapArchitect');
        const router = readFileSync(new URL('../router.js', import.meta.url), 'utf8');
        expect(router).not.toContain('persistArchitectDungeonMap');
        expect(router).not.toContain('locationRootExists');
        expect(actions).toContain('submitArchitectTask');
        expect(actions).toContain('createdRootOperationIndex');
        expect(executor).toContain('executeManualArchitectJob');
        expect(executor).toContain('completeMap');
        expect(executor).toContain('resolveHostedCreationContext');
        expect(executor).toContain('manualCreation: true');
        expect(executor).toContain('canonicalizeReciprocalConnectionDetails');
        expect(hooks).toContain('syncLocationMappingRuntime');
        expect(hooks).toContain('stopMapUpdaterPass()');
        expect(hooks).toContain('stopMapEvolutionPass()');
    });

    it('defines the complete structured map response contract', () => {
        expect(MAP_ARCHITECT_TOPOLOGY_JSON_SCHEMA.value.required).toEqual(['version', 'site', 'kind', 'threat', 'areas']);
        expect(MAP_ARCHITECT_TOPOLOGY_JSON_SCHEMA.value.properties).not.toHaveProperty('assets');
        expect(MAP_ARCHITECT_ASSETS_JSON_SCHEMA.value.required).toEqual(['assets']);
        expect(Object.keys(MAP_ARCHITECT_ASSETS_JSON_SCHEMA.value.properties)).toEqual(['assets']);
        expect(MAP_ARCHITECT_JSON_SCHEMA.name).toBe('dungeon_map_v3');
        expect(MAP_ARCHITECT_JSON_SCHEMA.returnInvalid).toBe(true);
        expect(MAP_ARCHITECT_JSON_SCHEMA.value.required).toEqual(['version', 'site', 'areas', 'assets']);
        expect(MAP_ARCHITECT_JSON_SCHEMA.value.properties.areas.items.required).toContain('connections');
        expect(MAP_ARCHITECT_JSON_SCHEMA.value.properties.assets.items.required).toContain('origin');
        expect(MAP_ARCHITECT_JSON_SCHEMA.value.properties.kind.enum).toEqual(['DUNGEON', 'SETTLEMENT', 'INTERIOR']);
        expect(MAP_ARCHITECT_JSON_SCHEMA.value.properties.threat.enum).toEqual(['NONE', 'LOW', 'MODERATE', 'HIGH', 'DEADLY']);
        expect(MAP_ARCHITECT_JSON_SCHEMA.value.properties.assets.items.properties.kind.enum)
            .toEqual(expect.arrayContaining(['OBJECT', 'BUILDING', 'SUBDUNGEON', 'SUBINTERIOR']));
    });

    it('preflights inclusion and hosting in the server atomic map plan', () => {
        const executor = readFileSync(new URL('../../../../../src/multihog/map-architect-executor.js', import.meta.url), 'utf8');
        const persistence = readFileSync(new URL('../../../../../src/multihog/map-architect-persist.js', import.meta.url), 'utf8');
        const hosting = readFileSync(new URL('../map-hosting.js', import.meta.url), 'utf8');
        expect(executor).toContain('resolveArchitectInclusions');
        expect(executor).toContain('architectInclusionErrors');
        expect(persistence).toContain('promoteHostedPeerAsset');
        expect(persistence).toContain('reparentHostedLocationEntries');
        expect(persistence).toContain('stampHostedPeerDocument');
        expect(persistence).toContain('ensureHostCoreMirror');
        expect(persistence).toContain('locationKeysForNewRoot');
        expect(hosting).toContain('is already hosted inside');
    });

    it('ships the current taxonomy prompts directly without prompt-signature migrations', () => {
        const defaults = readFileSync(new URL('../src/state/defaults.js', import.meta.url), 'utf8');
        const settings = readFileSync(new URL('../src/state/state-hydration.js', import.meta.url), 'utf8');
        expect(defaults).toContain("FACTORY_SETTINGS_VERSION = '2026.8.80'");
        expect(settings).not.toContain('promptSignature');
        expect(defaults).toContain('mapArchitectSystemPrompt: DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT');
        expect(defaults).toContain('mapUpdaterSystemPrompt: DEFAULT_MAP_UPDATER_SYSTEM_PROMPT');
        expect(defaults).toContain('mapEvolutionSystemPrompt: DEFAULT_MAP_EVOLUTION_SYSTEM_PROMPT');
    });

    it('defines a handshake-only brief contract for Auto map create', () => {
        expect(MAP_ARCHITECT_BRIEF_JSON_SCHEMA.name).toBe('map_architect_brief_v1');
        expect(MAP_ARCHITECT_BRIEF_JSON_SCHEMA.returnInvalid).toBe(true);
        expect(MAP_ARCHITECT_BRIEF_JSON_SCHEMA.value.required).toEqual(['entrance', 'kind', 'scale', 'threat', 'prompt', 'brief_description']);
        expect(MAP_ARCHITECT_BRIEF_JSON_SCHEMA.value.properties.kind.enum).toEqual(['DUNGEON', 'SETTLEMENT', 'INTERIOR']);
        expect(MAP_ARCHITECT_BRIEF_JSON_SCHEMA.value.properties.scale.enum).toEqual(['SMALL', 'MEDIUM', 'LARGE']);
        expect(MAP_ARCHITECT_BRIEF_JSON_SCHEMA.value.properties.keywords.maxItems).toBe(5);
        expect(DEFAULT_MAP_ARCHITECT_BRIEF_SYSTEM_PROMPT).toContain('filling only the CreateAreaMap handshake');
        expect(DEFAULT_MAP_ARCHITECT_BRIEF_SYSTEM_PROMPT).toContain('You do not design rooms');
        expect(DEFAULT_MAP_ARCHITECT_BRIEF_SYSTEM_PROMPT).toContain('USER BRIEF');
        expect(DEFAULT_MAP_ARCHITECT_BRIEF_SYSTEM_PROMPT).not.toContain('CREATE ONE PRIVATE MAP');
    });

    it('keeps topology and content placement as strictly separate prompts', () => {
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('topology specialist');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('Every connection must have a reverse connection');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('byte-identical detail');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('Geometry contains only the architectural envelope and fixed spatial structure');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('Never inventory a room inside geometry');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('company banner, reception desk, notice board');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('if it could reasonably be examined, used, owned, searched, taken, damaged independently');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('Familiar-site exception');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).toContain('SMALL 4-7, MEDIUM 7-12, LARGE 12-20');
        expect(DEFAULT_MAP_ARCHITECT_TOPOLOGY_SYSTEM_PROMPT).not.toMatch(/asset/i);

        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('content-placement specialist');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('do not alter, reproduce, rename, reorder, or add areas or connections');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('functional rooms normally receive at least one meaningful item');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('important rooms usually receive 2-4');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('MEDIUM 16-28');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('Do not create a BARRIER merely to duplicate');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('Every entry defaults to UNREVEALED');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('Never split a real group into identical singleton entries');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('single cook, clerk, guard, servant');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('GROUP must never use count:1');
        expect(DEFAULT_MAP_ARCHITECT_SYSTEM_PROMPT).toContain('Until Day 2, 4:40 AM');
        expect(MAP_ARCHITECT_ASSETS_JSON_SCHEMA.value.properties.assets.items.properties.count).toMatchObject({
            type: 'integer', minimum: 1, maximum: 99,
        });
        expect(MAP_ARCHITECT_ASSETS_JSON_SCHEMA.value.properties.assets.items.properties.duration.description)
            .toContain('absolute in-world temporal boundary');
    });
});
