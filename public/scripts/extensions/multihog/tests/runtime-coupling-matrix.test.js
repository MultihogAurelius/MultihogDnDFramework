import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
    declaredRuntimeStateFields,
    SCAN_ROOTS,
    productionFiles,
    discoverRuntimeBridgeSites,
    discoverRuntimeStateSites,
    siteKey,
    withOccurrenceIndex,
} from './runtime-coupling-scan.js';

const REQUIRED_FIELDS = [
    'id',
    'kind',
    'sourceFile',
    'enclosingName',
    'symbol',
    'role',
    'feature',
    'owningController',
    'sourceMatch',
];

const ALLOWED_KINDS = new Set(['bridge-import', 'bridge-call', 'runtime-state']);
const ALLOWED_ROLES = new Set(['import', 'reader', 'writer']);
const ALLOWED_CONTROLLERS = new Set([
    'app-entry',
    'adventure-companion',
    'api-setup',
    'character-creation',
    'character-creator',
    'chat-persistence',
    'chat-session',
    'display-groups',
    'dungeon-map',
    'game-cartridges',
    'game-master-card',
    'game-systems',
    'immersion',
    'lorebook-agent',
    'main-prompt',
    'map-evolution',
    'map-updater',
    'narrative-hooks',
    'npc-library',
    'onboarding',
    'portraits',
    'quests',
    'renderer',
    'settings-persistence',
    'settings-ui',
    'state-tracker',
    'sysprompt',
    'theme',
    'tracker-history',
    'tracker-panel',
    'ui-editors',
    'world-progression',
]);

function inventoryRows(inventory, kindPrefix) {
    const rows = kindPrefix === 'bridge' ? inventory.bridge : inventory.runtimeState;
    expect(Array.isArray(rows), `${kindPrefix} must be an array`).toBe(true);
    return rows;
}

function compareSites(discovered, listed) {
    const groupedSites = new Map();
    for (const site of discovered) {
        const key = siteKey(site);
        if (!groupedSites.has(key)) groupedSites.set(key, []);
        groupedSites.get(key).push(site);
    }
    const groupedInventory = new Map();
    for (const row of listed) {
        const key = siteKey(row);
        if (!groupedInventory.has(key)) groupedInventory.set(key, []);
        groupedInventory.get(key).push(row);
    }

    const unclassified = [];
    for (const [key, group] of groupedSites) {
        const listedGroup = groupedInventory.get(key) || [];
        if (listedGroup.length !== group.length) {
            unclassified.push(...group.slice(listedGroup.length).map(site => ({
                reason: listedGroup.length ? 'occurrence-count-mismatch' : 'unclassified',
                ...site,
            })));
        }
    }

    const stale = [];
    for (const [key, group] of groupedInventory) {
        const found = groupedSites.get(key) || [];
        if (found.length !== group.length) {
            stale.push(...group.slice(found.length).map(row => ({
                reason: found.length ? 'occurrence-count-mismatch' : 'stale',
                ...row,
            })));
        }
    }

    expect(unclassified, `unclassified rows:\n${JSON.stringify(unclassified, null, 2)}`).toEqual([]);
    expect(stale, `stale inventory rows:\n${JSON.stringify(stale, null, 2)}`).toEqual([]);
    expect(discovered.length).toBe(listed.length);
}

function validateRows(rows, allowedKinds) {
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length);
    for (const row of rows) {
        for (const field of REQUIRED_FIELDS) {
            expect(row[field], `${row.id || '(missing id)'} missing ${field}`).toBeTruthy();
        }
        expect(allowedKinds.has(row.kind), `${row.id} kind`).toBe(true);
        expect(ALLOWED_ROLES.has(row.role), `${row.id} role`).toBe(true);
        expect(ALLOWED_CONTROLLERS.has(row.owningController), `${row.id} owningController`).toBe(true);
        expect(Number.isInteger(row.occurrenceIndex ?? 0), `${row.id} occurrenceIndex`).toBe(true);
        if (row.boundSymbols !== undefined) {
            expect(Array.isArray(row.boundSymbols), `${row.id} boundSymbols`).toBe(true);
            expect(row.boundSymbols.length, `${row.id} boundSymbols`).toBeGreaterThan(0);
        }
    }
}

describe('runtime coupling matrix', () => {
    const inventory = JSON.parse(readFileSync(new URL('./runtime-coupling-matrix.json', import.meta.url), 'utf8'));

    it('classifies every production runtime-bridge import and call', () => {
        const rows = inventoryRows(inventory, 'bridge');
        validateRows(rows, new Set(['bridge-import', 'bridge-call']));
        compareSites(withOccurrenceIndex(discoverRuntimeBridgeSites()), rows);
        expect(rows).toEqual([]);
        expect(existsSync(new URL('../src/app/runtime-bridge.js', import.meta.url))).toBe(false);
        for (const file of SCAN_ROOTS.flatMap(productionFiles)) {
            expect(readFileSync(file, 'utf8'), file).not.toMatch(/runtime-bridge\.js|\b(?:configureRuntimeActions|getRuntimeActions)\s*\(/);
        }
    });

    it('keeps first-party modules off the extension context', () => {
        const files = [...SCAN_ROOTS.flatMap(productionFiles),
            new URL('../../../generation-client.js', import.meta.url),
            new URL('../../../native-generation-profile.js', import.meta.url)];
        for (const file of files) {
            expect(readFileSync(file, 'utf8'), file).not.toMatch(/\bSillyTavern\s*\??\.\s*getContext\b|['"][^'"]*st-context\.js['"]/);
        }
    });

    it('has removed the shared runtime-state module entirely', () => {
        expect(existsSync(new URL('../src/app/runtime-state.js', import.meta.url))).toBe(false);
        expect(discoverRuntimeStateSites()).toEqual([]);
        for (const file of SCAN_ROOTS.flatMap(root => productionFiles(root))) {
            expect(readFileSync(file, 'utf8'), file).not.toMatch(/(?:import|export)[^;]*['"][^'"]*runtime-state\.js['"]/);
        }
    });

    it('classifies every production runtimeState field read and write', () => {
        const rows = inventoryRows(inventory, 'runtimeState');
        validateRows(rows, new Set(['runtime-state']));
        compareSites(withOccurrenceIndex(discoverRuntimeStateSites()), rows);
    });

    it('keeps progress, navigation and dead callbacks out of the shared runtime registry', () => {
        const retired = new Set(['serverAgentRunning', 'applyServerRunSnapshot', 'currentChatId',
            'finalizeCyoaNarratorRender', 'isLoreOrMapAgentBusyRef', 'updateUiMemo', 'refreshLorebookAgentViews', 'syncPanelBgSettingsUi',
            'refreshImmersionView', 'hasActiveDungeonMap', 'syncAgentImmersionUi', 'openCyoaSettings', 'updateSkeletonStatus', 'parseNpcRelationship', 'resetTrackerUi', 'openPcDetail', 'openLocationDetail', 'openNpcDetail', 'refreshTrackerViewRef', 'syncSettingsUi', 'refreshAgentManifest', 'refreshNpcManifest']);
        expect(declaredRuntimeStateFields().filter(name => retired.has(name))).toEqual([]);
        expect(discoverRuntimeStateSites().filter(site => retired.has(site.symbol))).toEqual([]);
    });

    it('classifies every declared runtimeState field and every accessed field', () => {
        const rows = inventoryRows(inventory, 'runtimeState');
        const declared = declaredRuntimeStateFields();
        const inventoriedDeclared = new Set(
            rows.filter(row => row.enclosingName === '(declaration)').map(row => row.symbol),
        );
        expect([...declared].sort(), 'declared fields missing from the matrix').toEqual([...inventoriedDeclared].sort());

        const accessed = [...new Set(
            withOccurrenceIndex(discoverRuntimeStateSites())
                .filter(site => site.enclosingName !== '(declaration)')
                .map(site => site.symbol),
        )].sort();
        const inventoriedAccessed = [...new Set(
            rows.filter(row => row.enclosingName !== '(declaration)').map(row => row.symbol),
        )].sort();
        expect(accessed, 'accessed fields missing from the matrix').toEqual(inventoriedAccessed);
    });
});
