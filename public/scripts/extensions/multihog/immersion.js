import { escapeHtml } from './memo-processor.js';
import { chat } from '../../../script.js';
import { normalizeLocationPath, resolveLocationImageWithMeta, getLinkedPlayerCharacter, isLocationImageGenerating, resolvePortraitSrcForPlayerCharacter } from './portraits.js';
import { resolvePortraitDisplaySrc, lookupCustomPortraitSrc } from './portrait-storage.js';
import { formatLocationBreadcrumb } from './location-resolver.js';
import { readCampaignMaps, readPresentSceneNpcs } from '../../multihog/campaign-lore-views.js';
import { pickActiveSiteForLocation, resolveDungeonMapForLocation, resolveDungeonMapFromHistorySnapshot, stripDungeonMapSection } from './dungeon-reality.js';
import { buildDungeonMapGraph, renderDungeonMapEmbedHtml } from './dungeon-map-graph.js';
import { isDungeonMapDetached, isDungeonMapRevealAll } from './src/ui/panel/dungeon-map-panel.js';
import { isLocationMappingEnabled } from './src/state/section-enabled.js';
import { getTrackerHistoryMapOverlay } from '../../multihog/tracker-history-selection.js';
import { readCampaignLoreEntry } from '../../multihog/lore-catalog.js';
import { readSceneLocation, readSceneLocationByPath } from '../../multihog/scene-lore.js';
import { captureVisualScan } from '../../multihog/visual-catalog.js';
import { readSceneViewState } from '../../multihog/scene-state.js';

/**
 * Parse current location from recent chat status footer, then memo [TIME] block.
 * @param {string} [memo]
 * @returns {string}
 */
export function getCurrentLocationText(memo) {
    for (let i = chat.length - 1; i >= 0; i--) {
        const msgContent = chat[i]?.mes || chat[i]?.content || '';
        const m = msgContent.match(/\(Location:\s*([^)]+)\)/i);
        if (m) return m[1].trim();
    }
    const locMatch = (memo || '').match(/Location:\s*([^)\n]+)/i);
    return locMatch ? locMatch[1].trim() : '';
}
/**
 * Present Now NPCs from a name scan of the most recent narrator output only.
 * User messages are skipped so a player turn without NPC names does not clear the list.
 * CYOA choice/button blocks are ignored so names in unused options do not count.
 * Matches NPC entry labels (first/last name); ignores lorebook key[] keywords.
 * Independent of Lorebook Agent activeRouterKeys (avoids stale characters).
 * @param {object} settings
 * @returns {Promise<Array<{ id: string, label: string, portraitSrc: string, entryId: string, content?: string }>>}
 */
export async function loadActiveSceneNpcs(settings) {
    const s = settings || readSceneViewState();
    const matched = await readPresentSceneNpcs();
    return matched.map(m => ({
        id: m.id,
        entryId: m.id,
        label: m.label,
        content: m.content || '',
        portraitSrc: lookupCustomPortraitSrc(s, m.label, undefined, m.id),
    }));
}

/**
 * Player Character is always present in Scene View when linked to the chat.
 * @param {Array<{ id: string, label: string, portraitSrc: string, entryId: string, content?: string, isPlayerCharacter?: boolean }>} npcs
 * @param {object} settings
 */
function prependPlayerCharacterToSceneNpcs(npcs, settings) {
    const s = settings || readSceneViewState();
    const pc = getLinkedPlayerCharacter(s);
    if (!pc) return npcs;
    const portraitSrc = resolvePortraitSrcForPlayerCharacter(s, pc.name);
    return [{
        id: 'player-character',
        entryId: '',
        label: pc.name,
        portraitSrc,
        content: pc.bio || '',
        isPlayerCharacter: true,
    }, ...npcs];
}

/**
 * @param {string} path
 * @param {string} [entryId] Explicit identity captured from the rendered scene.
 * @returns {Promise<object|null>}
 */
export async function loadLocationEntryByPath(path, entryId = '') {
    if (!entryId) return readSceneLocationByPath(path);
    const row = await readCampaignLoreEntry(entryId, 'LOC');
    return row ? { ...row, content: stripDungeonMapSection(row.content) } : null;
}

/**
 * @param {string} entryId compact lorebook ID
 * @returns {Promise<object|null>}
 */
export async function loadNpcEntryByKey(entryId) {
    if (!entryId) return null;
    return readCampaignLoreEntry(entryId, 'NPC');
}

/**
 * Reads acknowledged component state and the current immutable campaign scope.
 * @returns {Promise<object>}
 */
export async function buildImmersionSceneState() {
    const s = readSceneViewState();
    const assertCurrent = captureVisualScan();
    if (!assertCurrent) throw Object.assign(new Error('No campaign is loaded for Scene View.'), { code: 'CAMPAIGN_NOT_LOADED' });

    const rawLocationText = getCurrentLocationText(s.currentMemo);
    const { resolvedPath, locationId, locationContent, entries } = await readSceneLocation(rawLocationText);
    assertCurrent();

    const storagePath = resolvedPath || (rawLocationText ? normalizeLocationPath(rawLocationText) : '');

    const locationImage = locationId
        ? resolveLocationImageWithMeta(storagePath, locationId).src
        : (storagePath ? resolveLocationImageWithMeta(storagePath, null).src : '');
    const locationBreadcrumb = resolvedPath ? formatLocationBreadcrumb(resolvedPath) : '';
    const locationLeaf = resolvedPath ? resolvedPath.split(' :: ').pop() : rawLocationText;

    let npcs = await loadActiveSceneNpcs(s);
    assertCurrent();
    npcs = prependPlayerCharacterToSceneNpcs(npcs, s);

    let dungeonMap = null;
    if (isLocationMappingEnabled(s)) {
        try {
            const overlay = getTrackerHistoryMapOverlay();
            if (overlay) {
                dungeonMap = resolveDungeonMapFromHistorySnapshot(overlay, rawLocationText || resolvedPath);
            } else {
                const { sites } = await readCampaignMaps();
                assertCurrent();
                const active = pickActiveSiteForLocation(sites || [], resolvedPath || rawLocationText);
                dungeonMap = active?.document
                    ? {
                        siteRoot: active.siteRoot || active.document.site,
                        document: active.document,
                        entryId: active.entryId || '',
                        bookName: active.book || '',
                    }
                    : resolveDungeonMapForLocation(entries, resolvedPath || rawLocationText);
            }
        } catch (err) {
            console.error('[RPG Tracker] dungeon map scene resolve failed:', err);
        }
    }

    return {
        assertCurrent,
        rawLocationText,
        resolvedPath,
        locationId,
        storagePath,
        locationContent,
        locationImage,
        locationBreadcrumb,
        locationLeaf,
        npcs,
        dungeonMap,
        locationImagesEnabled: !!s.locationImages,
        npcPortraitsEnabled: s.npcPortraits !== false,
        isLocationGenerating: storagePath ? isLocationImageGenerating(storagePath) : false,
    };
}

/**
 * @param {object} scene
 * @returns {string}
 */
export function renderImmersionViewHtml(scene) {
    const {
        rawLocationText,
        resolvedPath,
        locationImage,
        locationBreadcrumb,
        locationLeaf,
        npcs,
        locationImagesEnabled,
        npcPortraitsEnabled,
        isLocationGenerating,
    } = scene;

    const heroInner = locationImage
        ? `<img src="${escapeHtml(locationImage)}" alt="${escapeHtml(locationLeaf || 'Location')}">`
        : `<div class="rt-immersion-hero-placeholder">🗺️</div>`;

    const generatingOverlay = isLocationGenerating
        ? `<div class="rt-immersion-hero-loading" aria-live="polite">
            <i class="fa-solid fa-spinner fa-spin rt-immersion-hero-spinner" aria-hidden="true"></i>
            <span>Generating scene…</span>
        </div>`
        : '';

    const locTitle = resolvedPath
        ? escapeHtml(locationLeaf || resolvedPath)
        : escapeHtml(rawLocationText || 'Unknown Location');

    const breadcrumbHtml = resolvedPath && locationBreadcrumb
        ? `<div class="rt-immersion-breadcrumb">${escapeHtml(locationBreadcrumb)}</div>`
        : (rawLocationText
            ? `<div class="rt-immersion-breadcrumb rt-immersion-breadcrumb-unresolved" title="Scene location (not yet in Locations lorebook)">${escapeHtml(rawLocationText)}</div>`
            : '');

    const locDataAttrs = scene.locationId && scene.resolvedPath
        ? `data-loc-path="${escapeHtml(scene.resolvedPath)}"`
        : (scene.storagePath
            ? `data-loc-raw="${escapeHtml(scene.storagePath)}"`
            : '');

    const npcTiles = npcs.length > 0
        ? npcs.map(npc => {
            const thumb = (npcPortraitsEnabled && npc.portraitSrc)
                ? `<img src="${escapeHtml(npc.portraitSrc)}" alt="">`
                : `<span class="rt-immersion-npc-placeholder">👤</span>`;
            const pcClass = npc.isPlayerCharacter ? ' rt-immersion-npc-tile-pc' : '';
            const dataAttrs = npc.isPlayerCharacter
                ? 'data-is-pc="1"'
                : `data-npc-entry-id="${escapeHtml(npc.entryId)}"`;
            return `<button type="button" class="rt-immersion-npc-tile${pcClass}" ${dataAttrs} title="${escapeHtml(npc.label)}${npc.isPlayerCharacter ? ' (Player Character)' : ''}">
                <div class="rt-immersion-npc-thumb">${thumb}</div>
                <div class="rt-immersion-npc-name">${escapeHtml(npc.label)}</div>
            </button>`;
        }).join('')
        : `<div class="rt-immersion-empty">No player character linked and no NPCs named in the latest narrator output.</div>`;

    let mapHtml = '';
    if (scene.dungeonMap?.document) {
        const graph = buildDungeonMapGraph(scene.dungeonMap.document, {
            playerFacing: !isDungeonMapRevealAll(),
            currentLocation: rawLocationText || resolvedPath || '',
        });
        mapHtml = renderDungeonMapEmbedHtml(graph, {
            detached: isDungeonMapDetached(),
            siteRoot: scene.dungeonMap.siteRoot || graph.site,
        });
    }

    return `<div class="rt-immersion-root">
        ${locationImagesEnabled ? `
        <div class="rt-immersion-hero-wrap${isLocationGenerating ? ' rt-immersion-hero-generating' : ''}" ${locDataAttrs} role="button" tabindex="0" title="${isLocationGenerating ? 'Generating scene art…' : (locationImage ? 'Manage location image' : 'Set location image')}">
            ${heroInner}
            ${generatingOverlay}
            <div class="rt-immersion-hero-overlay">
                <div class="rt-immersion-hero-title">${locTitle}</div>
                ${breadcrumbHtml}
            </div>
        </div>` : `
        <div class="rt-immersion-loc-text-only">
            <div class="rt-immersion-hero-title">${locTitle}</div>
            ${breadcrumbHtml}
        </div>`}
        ${mapHtml}
        <div class="rt-immersion-section-label">Present now</div>
        <div class="rt-immersion-npc-grid">${npcTiles}</div>
    </div>`;
}
