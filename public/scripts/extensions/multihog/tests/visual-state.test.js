import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { stateAuthorityForKey } from '../../../multihog/schema-registry.js';
const services = vi.hoisted(() => ({ identity: {}, read: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read }));
import { readVisualState, readVisualChatId, VISUAL_CONFIGURATION_FIELDS } from '../../../multihog/visual-state.js';

describe('acknowledged visual component reads', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.identity = { state: 'loaded', chatId: 'original' };
        services.read.mockImplementation((component, options) => ({ scopeId: options.chatId || 'current', revision: 4,
            value: Object.freeze(component === 'global-config' ? { enablePortraits: true, pollinationsModel: 'flux' }
                : component === 'tracker' ? { currentMemo: 'Committed roster', playerCharacter: Object.freeze({ name: 'Cormac' }) }
                    : { customPortraits: Object.freeze({ cormac: 'managed-bytes' }), customLocationImages: Object.freeze({ Ward: 'managed-location' }) }) }));
    });

    it('selects only owning configuration, tracker and visual fields', () => {
        const view = readVisualState();
        expect(view).toMatchObject({ enablePortraits: true, currentMemo: 'Committed roster', customPortraits: { cormac: 'managed-bytes' } });
        expect(services.read.mock.calls).toEqual([
            ['global-config', { fields: VISUAL_CONFIGURATION_FIELDS }],
            ['tracker', { chatId: 'original', fields: ['currentMemo', 'playerCharacter', 'memoActorBindings'] }],
            ['visual', { chatId: 'original', fields: ['customPortraits', 'customLocationImages',
                'visualReferencesByEntryId', 'visualReferencesByActorId', 'visualReferencesBySubjectId'] }],
        ]);
        expect(Object.isFrozen(view)).toBe(true);
        expect(Object.isFrozen(view.customPortraits)).toBe(true);
        for (const field of VISUAL_CONFIGURATION_FIELDS) expect(stateAuthorityForKey(field)).toBe('global-config');
    });

    it('reads the current immutable chat, never a remembered settings partition', () => {
        readVisualState();
        services.identity.chatId = 'other';
        readVisualState();
        expect(services.read.mock.calls[4][1].chatId).toBe('other');
        expect(readVisualChatId()).toBe('other');
    });

    it('has an explicit no-campaign view, including failed loads', () => {
        services.identity.state = 'failed';
        expect(readVisualChatId()).toBeNull();
        expect(readVisualState()).toMatchObject({ currentMemo: '', playerCharacter: null, customPortraits: {}, customLocationImages: {} });
        expect(services.read).toHaveBeenCalledTimes(1);
    });

    it('does not turn component/bootstrap failures into a successful empty campaign', () => {
        services.read.mockImplementation(() => { throw new Error('Startup incomplete'); });
        expect(readVisualState).toThrow('Startup incomplete');
        services.read.mockReturnValue({ scopeId: 'wrong', value: {} });
        expect(readVisualState).toThrow(expect.objectContaining({ code: 'CAMPAIGN_NOT_LOADED' }));
    });

    it('removes the portrait controller settings and active-chat facade dependency', () => {
        const source = readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        expect(source).not.toContain('getSettings');
        expect(source).not.toContain("from './state-manager.js'");
        expect(source).toContain('readVisualState');
    });
});
