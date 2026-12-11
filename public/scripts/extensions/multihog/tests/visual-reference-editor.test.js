import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
const services = vi.hoisted(() => ({ identity: {}, signal: {}, view: {}, commit: vi.fn(), reassign: vi.fn(), resolve: vi.fn(), persist: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => services.view, commitVisualReferenceValue: services.commit,
    reassignVisualReferenceValue: services.reassign }));
vi.mock('../../../multihog/visual-subject-client.js', () => ({ resolveImageSubjectContext: services.resolve }));
import { createVisualReferenceEditor } from '../../../multihog/visual-reference-editor.js';

describe('owned manual visual reference writes', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.identity = { state: 'loaded', chatId: 'original', revision: 3 };
        services.signal = { aborted: false };
        services.view = Object.freeze({ scopeId: 'original', revision: 5, value: Object.freeze({
            customPortraits: Object.freeze({ Sera: 'old', Other: 'retained' }), customLocationImages: Object.freeze({ Ward: 'old-location' }) }) });
        services.persist.mockResolvedValue('managed-reference');
        services.resolve.mockImplementation(async selector => ({ chatId: 'original', expectedChatRevision: 3, expectedVisualRevision: 5,
            target: { subjectId: selector.kind === 'location' ? 'location-id' : 'actor-id', subjectChecksum: 'a'.repeat(64) } }));
        services.commit.mockImplementation(async (reference, context) => {
            const field = context.target.subjectId === 'location-id' ? 'customLocationImages' : 'customPortraits';
            const key = field === 'customLocationImages' ? 'Ward' : 'Sera';
            const map = { ...services.view.value[field] };
            if (reference) map[key] = reference; else delete map[key];
            services.view = { ...services.view, revision: services.view.revision + 1, value: { ...services.view.value, [field]: map } };
            return services.view;
        });
    });
    afterEach(() => vi.restoreAllMocks());
    it('retained-image review sends only the record ID and inspected target, retaining a failed mutation for retry', async () => {
        services.view = { ...services.view, value: { ...services.view.value, unassignedVisualReferences: {
            retained: { label: 'Unproven actor', reference: 'private-image-url', field: 'customPortraits' },
            location: { label: 'Unproven site', reference: 'other-url', field: 'customLocationImages' },
        } } };
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        expect(editor.retainedImages).toEqual([{ id: 'retained', label: 'Unproven actor' }]);
        services.reassign.mockRejectedValueOnce(new Error('lost acknowledgement'));
        await expect(editor.attachRetained('retained')).rejects.toThrow('lost acknowledgement');
        services.reassign.mockImplementationOnce(async () => {
            services.view = { ...services.view, revision: 6, value: { ...services.view.value, unassignedVisualReferences: {} } };
            return services.view;
        });
        await editor.attachRetained('retained');
        expect(services.reassign.mock.calls[0]).toEqual(['retained', {
            chatId: 'original', expectedChatRevision: 3, expectedVisualRevision: 5,
            target: { subjectId: 'actor-id', subjectChecksum: 'a'.repeat(64) },
        }, expect.any(String)]);
        expect(services.reassign.mock.calls[1][2]).toBe(services.reassign.mock.calls[0][2]);
        expect(JSON.stringify(services.reassign.mock.calls)).not.toContain('private-image-url');
        expect(editor.retainedImages).toEqual([]);
    });
    it('a retained review cannot cross navigation or borrow a record from a different visual category', async () => {
        services.view = { ...services.view, value: { ...services.view.value, unassignedVisualReferences: {
            retained: { label: 'Site', field: 'customLocationImages', reference: 'url' },
        } } };
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        await expect(editor.attachRetained('retained')).rejects.toThrow('no longer available');
        services.signal.aborted = true;
        await expect(editor.attachRetained('retained')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.reassign).not.toHaveBeenCalled();
    });
    it('submits inline bytes and the immutable subject without a browser-owned map', async () => {
        const original = services.view;
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        await editor.apply('data:image/png;base64,AQID');
        expect(services.persist).not.toHaveBeenCalled();
        expect(services.resolve).toHaveBeenCalledWith({ kind: 'character', label: 'Sera' });
        expect(services.commit).toHaveBeenCalledWith('data:image/png;base64,AQID',
            { chatId: 'original', expectedChatRevision: 3, expectedVisualRevision: 5,
                target: { subjectId: 'actor-id', subjectChecksum: 'a'.repeat(64) } }, expect.any(String));
        expect(original.value.customPortraits.Sera).toBe('old');
    });
    it('location attachments and intentional clears preserve unrelated entries', async () => {
        const editor = createVisualReferenceEditor({ field: 'customLocationImages', key: 'Ward' });
        await editor.apply('https://example.invalid/map.png');
        expect(services.persist).not.toHaveBeenCalled();
        await editor.apply(null);
        expect(services.resolve).toHaveBeenCalledWith({ kind: 'location', label: 'Ward' });
        expect(services.commit.mock.calls[1]).toEqual([null, { chatId: 'original', expectedChatRevision: 3, expectedVisualRevision: 6,
            target: { subjectId: 'location-id', subjectChecksum: 'a'.repeat(64) } }, expect.any(String)]);
        expect(services.view.value.customPortraits).toEqual({ Sera: 'old', Other: 'retained' });
    });
    it('navigation during acknowledgement never redirects the captured campaign write', async () => {
        const original = services.view;
        services.commit.mockImplementationOnce(async () => { services.identity = { ...services.identity, chatId: 'other' }; return services.view; });
        await expect(createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' }).apply('image')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.commit.mock.calls[0][1].chatId).toBe('original');
        expect(original.value.customPortraits.Sera).toBe('old');
    });
    it('navigation away and back invalidates the open editor', async () => {
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        services.signal.aborted = true;
        await expect(editor.apply('image')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.persist).not.toHaveBeenCalled();
    });
    it('an intervening visual write before approval fails closed', async () => {
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        services.view = { ...services.view, revision: 6 };
        await expect(editor.apply('image')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.commit).not.toHaveBeenCalled();
    });
    it('uses the latest chat revision when approving the same visual target', async () => {
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        services.identity.revision++;
        await editor.apply('image');
        expect(services.commit).toHaveBeenCalledWith('image', expect.objectContaining({
            expectedChatRevision: 4, expectedVisualRevision: 5, target: { subjectId: 'actor-id', subjectChecksum: 'a'.repeat(64) },
        }), expect.any(String));
    });
    it('failed commits leave the acknowledged view untouched and release the save lock', async () => {
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        const original = services.view;
        services.commit.mockRejectedValueOnce(new Error('Disk failure'));
        await expect(editor.apply(null)).rejects.toThrow('Disk failure');
        expect(services.view).toBe(original);
        await editor.apply(null);
        expect(services.commit.mock.calls[1][2]).toBe(services.commit.mock.calls[0][2]);
        expect(services.view.value.customPortraits).toEqual({ Other: 'retained' });
    });
    it('overlapping approvals cannot race within one editor', async () => {
        let release;
        services.commit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        const pending = editor.apply('image');
        await expect(editor.apply(null)).rejects.toThrow('already being saved');
        await Promise.resolve();
        release(services.view);
        await pending;
        expect(services.commit).toHaveBeenCalledTimes(1);
    });
    it('reserved keys and unloaded campaigns are not writable targets', () => {
        expect(() => createVisualReferenceEditor({ field: 'customPortraits', key: '__proto__' })).toThrow(TypeError);
        services.identity.state = 'failed';
        expect(() => createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });
    it('failed subject resolution never falls back to a name-keyed write', async () => {
        services.resolve.mockRejectedValueOnce(Object.assign(new Error('Ambiguous subject'), { code: 'VISUAL_SUBJECT_AMBIGUOUS' }));
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        await expect(editor.apply('image')).rejects.toMatchObject({ code: 'VISUAL_SUBJECT_AMBIGUOUS' });
        expect(services.commit).not.toHaveBeenCalled();
    });
    it('an unacknowledged approval cannot be replaced by a different mutation', async () => {
        services.commit.mockRejectedValueOnce(new Error('Lost acknowledgement'));
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        await expect(editor.apply('image')).rejects.toThrow('Lost acknowledgement');
        await expect(editor.apply(null)).rejects.toThrow('Retry the pending image change');
        expect(services.commit).toHaveBeenCalledTimes(1);
    });
    it('navigation during subject resolution rejects approval before dispatch', async () => {
        services.resolve.mockImplementationOnce(async () => { services.signal.aborted = true; return {}; });
        await expect(createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' }).apply('image')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.commit).not.toHaveBeenCalled();
    });
    it('attachment wrappers no longer mutate the flat settings facade or delete bytes before acknowledgement', () => {
        const body = fs.readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        for (const name of ['applyPortraitData', 'applyLocationImageData']) {
            const start = body.indexOf(`function ${name}(`);
            const implementation = body.slice(start, body.indexOf('\n}', start));
            expect(implementation).not.toMatch(/getSettings|persistVisualState|deletePortraitFile/);
            expect(implementation).toContain('.apply(src)');
        }
        const index = fs.readFileSync(new URL('../../../multihog/visual-settings-dialogs.js', import.meta.url), 'utf8');
        expect(index).toContain('capturePortraitReferenceEditor(entityName,');
        expect(index).toContain('captureLocationReferenceEditor(normPath,');
    });
    it('known lore and player cards resolve their explicit identity instead of ambiguous names', async () => {
        await createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera', selector: { kind: 'npc', entryId: 'NPC:7' } }).apply(null);
        expect(services.resolve).toHaveBeenCalledWith({ kind: 'npc', entryId: 'NPC:7' });
        const panel = (fs.readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + fs.readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
        expect(panel).toContain("{ kind: 'player' }");
        const location = fs.readFileSync(new URL('../../../multihog/location-detail-dialog.js', import.meta.url), 'utf8');
        expect(location).toContain('{ entryId: item.id }');
        const npc = fs.readFileSync(new URL('../../../multihog/npc-detail-dialog.js', import.meta.url), 'utf8');
        expect(npc).toContain('{ entryId: item.id }');
        expect((panel + location + npc).match(/\{ entryId: (?:node\.)?item\.id \}/g)).toHaveLength(4);
    });
});
