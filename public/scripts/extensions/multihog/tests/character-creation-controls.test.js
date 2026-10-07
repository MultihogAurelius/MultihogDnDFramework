import { beforeEach, describe, expect, it, vi } from 'vitest';

const services = vi.hoisted(() => ({ read: vi.fn(), commit: vi.fn(), profile: vi.fn(), preset: vi.fn() }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: services.read, commitGlobalValues: services.commit }));
vi.mock('../connection-profile-dropdown.js', () => ({ tryBindConnectionProfileDropdown: services.profile }));
vi.mock('../completion-preset-dropdown.js', () => ({ bindCompletionPresetDropdown: services.preset }));
import { bindCharacterCreationConnectionSettings, getCharacterCreationConnectionSettings } from '../character-creation-connection.js';

describe('acknowledged Character Creation controls', () => {
    let source, drawer, root, view;
    beforeEach(() => {
        vi.clearAllMocks();
        view = { revision: 8, value: Object.freeze({ characterCreationConnectionSource: 'profile',
            characterCreationConnectionProfileId: 'saved-id', characterCreationCompletionPresetId: 'preset-id' }) };
        services.read.mockReturnValue(view);
        services.commit.mockImplementation(async values => ({ revision: 9, value: { ...view.value, ...values } }));
        source = { value: '', disabled: false, addEventListener: vi.fn((type, fn) => { source.change = fn; }) };
        const group = { style: {} };
        drawer = { dataset: {}, querySelector: selector => selector.endsWith('-source') ? source
            : selector.endsWith('-group') ? group : {}, querySelectorAll: () => [source] };
        root = { querySelector: () => drawer };
        globalThis.toastr = { error: vi.fn() };
    });

    it('reads only its owning global fields and serializes acknowledged revisions', async () => {
        bindCharacterCreationConnectionSettings(root);
        expect(source.value).toBe('profile');
        expect(services.profile.mock.calls[0][1]).toBe('saved-id');
        source.value = 'default'; source.change();
        services.preset.mock.calls[0][2]('new-preset');
        await vi.waitFor(() => expect(services.commit).toHaveBeenCalledTimes(2));
        expect(services.commit.mock.calls).toEqual([
            [{ characterCreationConnectionSource: 'default' }, { expectedRevision: 8 }],
            [{ characterCreationCompletionPresetId: 'new-preset' }, { expectedRevision: 9 }],
        ]);
        expect(view.value.characterCreationConnectionSource).toBe('profile');
        expect(getCharacterCreationConnectionSettings().connectionProfileId).toBe('saved-id');
        expect(services.read).toHaveBeenCalledWith('global-config', { fields: expect.arrayContaining(['characterCreationConnectionProfileId']) });
    });

    it('stops queued writes and disables controls after a failed acknowledgement', async () => {
        services.commit.mockRejectedValue(new Error('Revision conflict'));
        bindCharacterCreationConnectionSettings(root);
        source.value = 'default'; source.change();
        services.preset.mock.calls[0][2]('must-not-write');
        await vi.waitFor(() => expect(globalThis.toastr.error).toHaveBeenCalledOnce());
        expect(source.disabled).toBe(true);
        expect(services.commit).toHaveBeenCalledOnce();
        expect(view.revision).toBe(8);
    });
});
