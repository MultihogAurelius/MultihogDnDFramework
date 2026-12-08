vi.mock('../../../multihog/tracker-view.js', () => ({ syncMemoView: vi.fn(), refreshRenderedView: vi.fn() }));
vi.mock('../../../multihog/schedule-status.js', () => ({ renderEvolutionScheduleStatus: vi.fn() }));
vi.mock('../../../multihog/npc-detail-dialog.js', () => ({ showNpcDetail: vi.fn() }));
vi.mock('../../../multihog/location-detail-dialog.js', () => ({ showLocationDetail: vi.fn(), getLocationDescription: vi.fn() }));
vi.mock('../../../multihog/player-card-dialog.js', () => ({ showPlayerCardDetail: vi.fn() }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../popup.js', () => ({ callGenericPopup: vi.fn(), POPUP_TYPE: { TEXT: 1 } }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
vi.mock('../map-evolution.js', () => ({ loadMappedEvolutionSite: vi.fn(), runMapEvolutionPass: vi.fn() }));
vi.mock('../../../multihog/scene-state.js', () => ({ readSceneViewState: vi.fn() }));
vi.mock('../immersion.js', () => ({ buildImmersionSceneState: vi.fn(), getCurrentLocationText: memo => memo,
    loadLocationEntryByPath: vi.fn(), loadNpcEntryByKey: vi.fn(), renderImmersionViewHtml: vi.fn() }));
vi.mock('../../../multihog/visual-settings-dialogs.js', () => ({ showLocationImageSettingsMenu: vi.fn() }));
import { readFileSync } from 'node:fs';
import { createSceneViewController } from '../src/ui/panel/panel-scene-view.js';
import { captureDungeonMapViewport, restoreDungeonMapViewport } from '../src/ui/panel/dungeon-map-panel.js';

beforeEach(() => vi.stubGlobal('HTMLElement', class {}));
afterEach(() => vi.unstubAllGlobals());

function mountController(settings, extra = {}) {
    const immersion = { style: {}, querySelector: () => null, querySelectorAll: () => [] };
    const manifest = { style: {} };
    const records = { classList: { toggle: () => {} }, setAttribute: () => {} };
    const visualization = { classList: { toggle: () => {} }, setAttribute: () => {} };
    const switcher = { style: {} };
    const title = { style: {} };
    const elements = new Map([
        ['#rt-agent-immersion-view', immersion],
        ['#rt-agent-manifest-list', manifest],
        ['#rt-agent-view-mode-records', records],
        ['#rt-agent-view-mode-visualization', visualization],
        ['#rt-agent-view-mode-switch', switcher],
        ['#rt-agent-campaign-header-title', title],
    ]);
    const agentPanel = { querySelector: selector => elements.get(selector) || null, style: {} };
    const controller = createSceneViewController({
        readPanel: () => agentPanel,
        buildImmersionSceneState: async () => ({}),
        readSceneViewState: () => settings,
        readCampaignId: () => 'chat-a',
        loadLocationEntryByPath: async () => null,
        loadNpcEntryByKey: async () => null,
        renderImmersionViewHtml: () => '',
        showLocationImageSettingsMenu: async () => {},
        ...extra,
    });
    return { controller, immersion, manifest, switcher, title, agentPanel };
}

describe('Scene View controller', () => {
    it('sets chat scene art from the current location and clears it when the location or preference changes', async () => {
        const settings = { enabled: true, locationImages: true, portraitAutoApplyLocationBackground: true, currentMemo: 'Ward' };
        const setChatBackground = vi.fn();
        const { controller } = mountController(settings, {
            buildImmersionSceneState: async () => ({ rawLocationText: 'Ward', locationImage: '/ward.png' }), setChatBackground,
        });
        await controller.refreshImmersionView();
        expect(setChatBackground).toHaveBeenLastCalledWith('/ward.png');
        settings.currentMemo = 'Harbor';
        await controller.refreshImmersionView();
        expect(setChatBackground).toHaveBeenLastCalledWith('');
        settings.currentMemo = 'Ward';
        settings.portraitAutoApplyLocationBackground = false;
        await controller.refreshImmersionView();
        expect(setChatBackground).toHaveBeenLastCalledWith('');
    });
    it('does not lend the previous mounted panel map availability to a replacement', async () => {
        let panel;
        const setup = mountController({ locationImages: false, agentImmersionMode: true }, {
            readPanel: () => panel, buildImmersionSceneState: async () => ({ dungeonMap: {} }),
        });
        panel = setup.agentPanel;
        await setup.controller.refreshImmersionView();
        expect(setup.controller.hasActiveDungeonMap()).toBe(true);
        panel = { querySelector: () => null, style: {} };
        expect(setup.controller.hasActiveDungeonMap()).toBe(false);
    });
    it('does not request a campaign scene during the global-only startup phase', async () => {
        const build = vi.fn();
        const { controller, immersion } = mountController({ locationImages: false, agentImmersionMode: true }, {
            readCampaignId: () => null, buildImmersionSceneState: build,
        });
        immersion.innerHTML = 'Old scene';
        await controller.refreshImmersionView();
        expect(build).not.toHaveBeenCalled(); expect(immersion.innerHTML).toBe('');
        expect(controller.hasActiveDungeonMap()).toBe(false);
    });
    it('does not erase or redraw the new campaign when a previous scene read finishes after navigation', async () => {
        const render = vi.fn();
        const { controller, immersion } = mountController({ locationImages: true, agentImmersionMode: true }, {
            buildImmersionSceneState: async () => { throw Object.assign(new Error('Navigation'), { code: 'CAMPAIGN_CHANGED' }); },
            renderImmersionViewHtml: render,
        });
        immersion.innerHTML = 'New campaign view';
        await controller.refreshImmersionView();
        expect(immersion.innerHTML).toBe('New campaign view');
        expect(controller.hasActiveDungeonMap()).toBe(false);
        expect(render).not.toHaveBeenCalled();
    });
    it('opens location image controls directly from the Visuals/Map hero image', () => {
        const source = readFileSync(new URL('../src/ui/panel/panel-scene-view.js', import.meta.url), 'utf8');
        const heroStart = source.indexOf("const hero = root.querySelector('.rt-immersion-hero-wrap')");
        const npcStart = source.indexOf("root.querySelectorAll('.rt-immersion-npc-tile')", heroStart);
        const heroHandler = source.slice(heroStart, npcStart);
        expect(heroHandler).toContain('await showLocationImageSettingsMenu(');
        expect(heroHandler).not.toContain('_rpgAgentOpenLocationDetail');
    });

    it('clicking an unresolved scene location hero opens location image controls directly', async () => {
        const listeners = {};
        const hero = {
            getAttribute: name => (name === 'data-loc-raw' ? 'Corver City, Lower Fenn, White Investigations Office' : null),
            addEventListener: (event, fn) => { listeners[event] = fn; },
        };
        const showMenu = vi.fn(async () => {});
        const setup = mountController({ locationImages: true, agentImmersionMode: true }, {
            buildImmersionSceneState: async () => ({ rawLocationText: 'Corver City, Lower Fenn, White Investigations Office', locationImagesEnabled: true }),
            renderImmersionViewHtml: () => '<div class="rt-immersion-hero-wrap"></div>',
            showLocationImageSettingsMenu: showMenu,
        });
        setup.immersion.querySelector = sel => (sel === '.rt-immersion-hero-wrap' ? hero : null);
        await setup.controller.refreshImmersionView();
        expect(typeof listeners.click).toBe('function');
        listeners.click();
        await Promise.resolve();
        expect(showMenu).toHaveBeenCalledWith(
            'Corver City, Lower Fenn, White Investigations Office',
            expect.any(Function),
            '',
            {},
        );
    });

    it('restores a map graph viewport after the refresh replaces its scroll container', () => {
        const original = { scrollLeft: 284, scrollTop: 96 };
        const replacement = { scrollLeft: 0, scrollTop: 0 };
        const beforeRefresh = {
            querySelectorAll: () => [original],
        };
        const afterRefresh = {
            querySelectorAll: () => [replacement],
        };

        const viewport = captureDungeonMapViewport(beforeRefresh);
        restoreDungeonMapViewport(afterRefresh, viewport);

        expect(replacement.scrollLeft).toBe(284);
        expect(replacement.scrollTop).toBe(96);
    });

    it('keeps the Records view visible when location images are disabled and no map is active', () => {
        const settings = { locationImages: false, agentImmersionMode: true };
        const { controller, immersion, manifest, switcher, title } = mountController(settings);

        controller.syncAgentImmersionUi();

        expect(settings.agentImmersionMode).toBe(true);
        expect(immersion.style.display).toBe('none');
        expect(manifest.style.display).toBe('flex');
        expect(switcher.style.display).toBe('none');
        expect(title.style.display).toBe('block');
    });

    it('shows Visuals/Map when a mapped site is active even without location images', async () => {
        const settings = { locationImages: false, agentImmersionMode: true };
        const { controller, immersion, manifest, switcher, title } = mountController(settings, { buildImmersionSceneState: async () => ({ dungeonMap: {} }) });

        await controller.refreshImmersionView();

        expect(immersion.style.display).toBe('flex');
        expect(manifest.style.display).toBe('none');
        expect(switcher.style.display).toBe('');
        expect(title.style.display).toBe('none');
    });

    it('owns map availability per campaign and clears the view on unload', async () => {
        let chatId = 'chat-a';
        const build = vi.fn(async () => ({ dungeonMap: {} }));
        const { controller, immersion } = mountController({ locationImages: false, agentImmersionMode: true }, {
            readCampaignId: () => chatId, buildImmersionSceneState: build,
        });
        await controller.refreshImmersionView();
        expect(controller.hasActiveDungeonMap()).toBe(true);
        chatId = 'chat-b';
        expect(controller.hasActiveDungeonMap()).toBe(false);
        chatId = null; immersion.innerHTML = 'Previous scene';
        await controller.refreshImmersionView();
        expect(controller.hasActiveDungeonMap()).toBe(false);
        expect(immersion.innerHTML).toBe('');
        expect(build).toHaveBeenCalledTimes(1);
    });

    it('keeps controller instances independent without installing shared runtime methods', async () => {
        const settings = { locationImages: false, agentImmersionMode: true };
        const first = mountController(settings, { buildImmersionSceneState: async () => ({ dungeonMap: {} }) }).controller;
        const second = mountController(settings).controller;
        expect(Object.isFrozen(first)).toBe(true);
        await first.refreshImmersionView(); await second.refreshImmersionView();
        expect(first.hasActiveDungeonMap()).toBe(true);
        expect(second.hasActiveDungeonMap()).toBe(false);
        second.resetSceneView();
        expect(first.hasActiveDungeonMap()).toBe(true);
        first.resetSceneView();
        expect(first.hasActiveDungeonMap()).toBe(false);
    });

    it.each(['campaign', 'panel'])('cannot publish a scene after its %s binding changes during the read', async binding => {
        let chatId = 'chat-a', panel, release, started;
        const entered = new Promise(resolve => { started = resolve; });
        const rendered = vi.fn(() => 'Old rendered scene');
        const setup = mountController({ locationImages: true, agentImmersionMode: true }, {
            readPanel: () => panel, readCampaignId: () => chatId,
            buildImmersionSceneState: async () => { started(); return new Promise(resolve => { release = resolve; }); },
            renderImmersionViewHtml: rendered,
        });
        panel = setup.agentPanel;
        setup.immersion.innerHTML = 'Current scene';
        const pending = setup.controller.refreshImmersionView();
        await entered;
        if (binding === 'campaign') chatId = 'chat-b';
        else panel = { querySelector: () => null, style: {} };
        release({ dungeonMap: {} });
        await pending;
        expect(rendered).not.toHaveBeenCalled();
        expect(setup.immersion.innerHTML).toBe('Current scene');
        expect(setup.controller.hasActiveDungeonMap()).toBe(false);
    });
});
