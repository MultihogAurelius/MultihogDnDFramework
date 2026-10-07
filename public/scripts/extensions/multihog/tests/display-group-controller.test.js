import { describe, expect, it, vi } from 'vitest';
import { createDisplayGroupController } from '../src/features/display-group-controller.js';

const group = (id, members = ['ALPHA']) => ({ id, name: id, icon: '🗂️', enabled: true, members });
function fixture() {
    const value = { displayGroups: [group('first'), group('second', ['BETA'])], displayGroupsEnabled: false,
        displayGroupsShowGaps: false, customFields: [{ tag: 'ALPHA', label: 'Alpha' }] };
    const read = vi.fn(() => ({ revision: 6, value }));
    let revision = 6;
    const commit = vi.fn(async values => ({ revision: ++revision, value: values }));
    return { controller: createDisplayGroupController({ read, commit }), read, commit, value };
}

describe('acknowledged Display Groups controller', () => {
    it('captures only owning configuration and publishes after acknowledgement', async () => {
        const { controller, read, commit, value } = fixture();
        let acknowledge;
        commit.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
        const pending = controller.dispatch({ type: 'set-option', key: 'displayGroupsEnabled', value: true });
        await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
        expect(controller.snapshot().value.displayGroupsEnabled).toBe(false);
        expect(value.displayGroupsEnabled).toBe(false);
        acknowledge({ revision: 7, value: { displayGroupsEnabled: true } });
        expect((await pending).value.displayGroupsEnabled).toBe(true);
        expect(read).toHaveBeenCalledWith('global-config', { fields: ['displayGroups', 'displayGroupsEnabled', 'displayGroupsShowGaps', 'customFields'] });
        expect(commit).toHaveBeenCalledWith({ displayGroupsEnabled: true }, { expectedRevision: 6 });
    });

    it('targets immutable group IDs after deletion changes list order', async () => {
        const { controller, commit } = fixture();
        const first = controller.dispatch({ type: 'delete-group', id: 'first' });
        const second = controller.dispatch({ type: 'set-group-enabled', id: 'second', enabled: false });
        await first; await second;
        expect(controller.snapshot().value.displayGroups).toEqual([{ ...group('second', ['BETA']), enabled: false }]);
        expect(commit.mock.calls.map(call => call[1])).toEqual([{ expectedRevision: 6 }, { expectedRevision: 7 }]);
        expect(commit.mock.calls.every(call => Object.keys(call[0]).join() === 'displayGroups')).toBe(true);
    });

    it('captures detached commands and returns detached editor drafts', async () => {
        const { controller } = fixture();
        const command = { type: 'upsert-group', create: true, group: group('third', ['GAMMA']) };
        const saving = controller.dispatch(command);
        command.group.members.push('ALPHA');
        await saving;
        const draft = controller.snapshot();
        draft.value.displayGroups.pop();
        expect(controller.snapshot().value.displayGroups.at(-1).members).toEqual(['GAMMA']);
    });

    it('does not publish or continue queued commands after failed acknowledgement', async () => {
        const { controller, commit } = fixture();
        commit.mockRejectedValueOnce(Object.assign(new Error('Stale editor'), { code: 'REVISION_CONFLICT' }));
        const before = controller.snapshot();
        const writes = [controller.dispatch({ type: 'delete-group', id: 'first' }),
            controller.dispatch({ type: 'set-option', key: 'displayGroupsEnabled', value: true })];
        expect((await Promise.allSettled(writes)).every(result => result.status === 'rejected')).toBe(true);
        expect(controller.snapshot()).toEqual(before);
        expect(commit).toHaveBeenCalledOnce();
        await expect(controller.flush()).rejects.toThrow('Stale editor');
    });

    it.each([
        { type: 'set-option', key: 'currentMemo', value: true },
        { type: 'delete-group', id: 'missing' },
        { type: 'upsert-group', create: false, group: group('missing') },
        { type: 'upsert-group', create: true, group: group('first') },
        { type: 'upsert-group', create: true, group: group('third', ['ALPHA']) },
    ])('rejects invalid or overlapping commands without a write: %j', async command => {
        const { controller, commit } = fixture();
        await expect(controller.dispatch(command)).rejects.toThrow();
        expect(commit).not.toHaveBeenCalled();
    });

    it('refuses commands from a closed editor', async () => {
        const { controller, commit } = fixture();
        controller.close();
        await expect(controller.dispatch({ type: 'delete-group', id: 'first' })).rejects.toThrow('closed');
        expect(commit).not.toHaveBeenCalled();
    });
});
