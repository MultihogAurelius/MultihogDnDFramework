import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const chat = vi.hoisted(() => ({ state: 'loaded', chatId: 'chat-a' }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => chat }));
import { appStateClient } from '../../../app-state-client.js';
import { initializeSqliteStateStore, readStateComponent } from '../src/state/sqlite-state-store.js';
import { componentKeys } from '../../../multihog/schema-registry.js';
import { renderMemoAsCards, tryRenderMarker } from '../renderer.js';
import { createRendererStateReader, readRendererConfiguration, readOnboardingConfiguration, readRendererVisual,
    getBarBackground, getBarShowAsPercentage, getBarAnimateChanges, RENDERER_GLOBAL_FIELDS, RENDERER_CAMPAIGN_FIELDS,
    ONBOARDING_GLOBAL_FIELDS, ONBOARDING_SCHEDULER_FIELDS, RENDERER_VISUAL_FIELDS } from '../../../multihog/renderer-state.js';

describe('acknowledged renderer components', () => {
    beforeEach(async () => {
        Object.assign(chat, { state: 'loaded', chatId: 'chat-a' });
        vi.spyOn(appStateClient, 'markMultihogLoaded').mockImplementation(() => {});
        vi.spyOn(appStateClient, 'post').mockImplementation(async (url, body) => {
            if (url === '/api/worldinfo/scope/get') return new Response(JSON.stringify({ scopeId: body.scopeId, scopeState: { revision: 0, value: {} } }));
            if (url !== '/api/multihog/bootstrap') throw new Error(`Unexpected write: ${url}`);
            return new Response(JSON.stringify({ global: { revision: 3, value: {
                inventoryWorthMode: 'display', customFields: [{ tag: 'COURAGE', renderType: 'PLAIN' }],
                barColors: { 'PC:HP': { mode: 'solid', color: '#123456', showAsPercentage: true, animateChanges: true } },
                onboardingGenre: 'mystery', displayGroupsEnabled: true,
            } }, campaign: {
                'campaign-config': { revision: 5, value: { blockOrder: ['COURAGE'], modulePageSizes: { COURAGE: 2 },
                    syspromptModules: { questsDeadlines: true } } },
                scheduler: { revision: 4, value: { initialTime: '11:00 AM', use24hTime: true } },
                tracker: { revision: 7, value: { currentMemo: 'Private memo', memoActorBindings: { actor: 'Sera' } } },
                visual: { revision: 2, value: { visualReferencesByActorId: { actor: { src: '/acknowledged.png' } } } },
            }, history: { memoHistory: [], dungeonMapHistory: [] }, summary: {} }));
        });
        await initializeSqliteStateStore({ chatId: 'chat-a' });
    });
    afterEach(() => vi.restoreAllMocks());

    it('declares every render field under its actual authority', () => {
        for (const [component, fields] of [['global-config', RENDERER_GLOBAL_FIELDS], ['campaign-config', RENDERER_CAMPAIGN_FIELDS],
            ['global-config', ONBOARDING_GLOBAL_FIELDS], ['scheduler', ONBOARDING_SCHEDULER_FIELDS], ['visual', RENDERER_VISUAL_FIELDS]]) {
            expect(fields.every(field => componentKeys(component).includes(field))).toBe(true);
            expect(new Set(fields).size).toBe(fields.length);
        }
    });

    it('reads immutable owning fields without browser storage or write-on-read repair', () => {
        const read = vi.spyOn(localStorage, 'getItem'), write = vi.spyOn(localStorage, 'setItem');
        const before = readStateComponent('tracker', { fields: ['currentMemo'] });
        expect(() => { before.value.currentMemo = 'Uncommitted'; }).toThrow();
        expect(readStateComponent('tracker', { fields: ['currentMemo'] })).toEqual(before);
        expect(read).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    });
    it('renders acknowledged fields rather than staged mutable editor values', () => {
        const staged = { modulePageSizes: {}, ...structuredClone(readStateComponent('global-config', { fields: ['barColors'] }).value) };
        staged.inventoryWorthMode = 'hover'; staged.blockOrder = ['STAGED']; staged.modulePageSizes.COURAGE = 999;
        staged.barColors['PC:HP'].color = '#ffffff'; staged.onboardingGenre = 'staged'; staged.initialTime = 'Midnight';
        const configuration = readRendererConfiguration();
        expect(configuration).toMatchObject({ inventoryWorthMode: 'display', blockOrder: ['COURAGE'], modulePageSizes: { COURAGE: 2 } });
        expect(configuration).not.toHaveProperty('currentMemo'); expect(configuration).not.toHaveProperty('customPortraits');
        expect(configuration).not.toHaveProperty('barColors'); expect(configuration).not.toHaveProperty('stockPrompts');
        expect(Object.isFrozen(configuration)).toBe(true); expect(Object.isFrozen(configuration.modulePageSizes)).toBe(true);
        expect(readOnboardingConfiguration()).toMatchObject({ onboardingGenre: 'mystery', initialTime: '11:00 AM', use24hTime: true });
        expect(getBarBackground('PC:HP', '#00ffaa', 20)).toBe('#123456');
        expect(getBarShowAsPercentage('PC:HP')).toBe(true); expect(getBarAnimateChanges('PC:HP')).toBe(true);
        expect(readRendererVisual()).toMatchObject({ memoActorBindings: { actor: 'Sera' }, visualReferencesByActorId: { actor: { src: '/acknowledged.png' } } });
        expect(readRendererVisual()).not.toHaveProperty('currentMemo'); expect(readRendererVisual()).not.toHaveProperty('customLocationImages');
    });
    it('uses only owned rendering slices and does not write while reading', () => {
        appStateClient.post.mockClear(); readRendererConfiguration(); readOnboardingConfiguration(); readRendererVisual();
        expect(appStateClient.post).not.toHaveBeenCalled();
        const read = vi.fn((_component, { fields }) => ({ scopeId: 'chat-a', value: Object.fromEntries(fields.map(field => [field, 1])) }));
        const reader = createRendererStateReader({ read, identity: () => chat });
        reader.configuration(); reader.onboarding(); reader.barBackground('bar', '#ffffff');
        expect(read.mock.calls.map(([component]) => component)).toEqual(['global-config', 'campaign-config', 'global-config', 'scheduler', 'global-config']);
        expect(read.mock.calls.every(([, options]) => Array.isArray(options.fields) && options.fields.length)).toBe(true);
        read.mockClear(); reader.configuration(['animateAllCustomBarChanges']);
        expect(read.mock.calls).toEqual([['global-config', { fields: ['animateAllCustomBarChanges'] }]]);
        read.mockClear(); reader.configuration(['modules']);
        expect(read.mock.calls).toEqual([['campaign-config', { chatId: 'chat-a', fields: ['modules'] }]]);
        expect(() => reader.configuration(['stockPrompts'])).toThrow('Unknown renderer configuration');
    });
    it('keeps actual card HTML and bars on acknowledged values while editors stage different values', () => {
        const memo = '[COURAGE]\nSteady\n[/COURAGE]';
        const before = renderMemoAsCards(memo, null, {});
        const bar = tryRenderMarker('HP: ((BAR)) 20/100', 'PC');
        const staged = { modulePageSizes: {}, ...structuredClone(readStateComponent('global-config', { fields: ['barColors'] }).value) };
        staged.customFields = [{ tag: 'COURAGE', label: 'Unacknowledged label', renderType: 'PILLS' }];
        staged.categoryRenderOptions = { COURAGE: { fontSize: 80 } }; staged.modulePageSizes.COURAGE = 999;
        staged.barColors = {}; staged.blockOrder = ['OTHER'];
        expect(renderMemoAsCards(memo, null, {})).toBe(before);
        expect(tryRenderMarker('HP: ((BAR)) 20/100', 'PC')).toBe(bar);
        expect(before).not.toContain('Unacknowledged label');
    });
    it('does not reuse campaign components after navigation, but supports global-only onboarding before selection', () => {
        chat.chatId = 'chat-b';
        expect(() => readRendererConfiguration()).toThrow('requested campaign is not loaded');
        expect(() => readOnboardingConfiguration()).toThrow('requested campaign is not loaded');
        chat.state = 'unloaded'; chat.chatId = null;
        expect(readRendererConfiguration()).not.toHaveProperty('blockOrder');
        expect(readOnboardingConfiguration()).toMatchObject({ onboardingGenre: 'mystery' });
        expect(readOnboardingConfiguration()).not.toHaveProperty('initialTime');
    });
    it('keeps bar defaults and dynamic/gradient behavior without the settings facade', () => {
        const read = () => ({ value: { barColors: { gradient: { mode: 'gradient', color: 'red', color2: 'blue' }, dynamic: { mode: 'dynamic' } } } });
        const reader = createRendererStateReader({ read });
        expect(reader.barBackground(null, 'fallback')).toBe('fallback');
        expect(reader.barBackground('gradient', 'fallback')).toBe('linear-gradient(90deg, red, blue)');
        expect(reader.barBackground('dynamic', 'fallback', 20)).toBe('#ff5555');
        expect(reader.barPercentage(null)).toBe(false); expect(reader.barAnimation('missing')).toBe(false);
    });
    it('removes all renderer reads and bar helpers from the old mutable settings authority', () => {
        const renderer = readFileSync(new URL('../renderer.js', import.meta.url), 'utf8');
        expect(renderer).not.toContain('getSettings'); expect(renderer).not.toContain("from './state-manager.js'");
        const legacy = readFileSync(new URL('../state-manager.js', import.meta.url), 'utf8');
        for (const symbol of ['getBarBackground', 'getBarAnimateChanges', 'getBarShowAsPercentage']) expect(legacy).not.toContain(symbol);
    });
});
