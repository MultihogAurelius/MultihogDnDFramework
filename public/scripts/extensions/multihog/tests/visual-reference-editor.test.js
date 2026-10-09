import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
const services = vi.hoisted(() => ({ identity: {}, signal: {}, view: {}, commit: vi.fn(), persist: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => services.view, commitCampaignValues: services.commit }));
vi.mock('../portrait-storage.js', () => ({ persistPortraitSrc: services.persist }));
import { createVisualReferenceEditor } from '../../../multihog/visual-reference-editor.js';

describe('owned manual visual reference writes', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        services.identity = { state: 'loaded', chatId: 'original', revision: 3 };
        services.signal = { aborted: false };
        services.view = Object.freeze({ scopeId: 'original', revision: 5, value: Object.freeze({
            customPortraits: Object.freeze({ Sera: 'old', Other: 'retained' }), customLocationImages: Object.freeze({ Ward: 'old-location' }) }) });
        services.persist.mockResolvedValue('managed-reference');
        services.commit.mockImplementation(async values => {
            services.view = { ...services.view, revision: services.view.revision + 1, value: { ...services.view.value, ...values } };
            return services.view;
        });
    });
    afterEach(() => vi.restoreAllMocks());
    it('uploads with the captured campaign and commits only the detached owning field', async () => {
        const original = services.view;
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        await editor.apply('data:image/png;base64,AQID');
        expect(services.persist).toHaveBeenCalledWith('data:image/png;base64,AQID', 'original', 'Sera');
        expect(services.commit).toHaveBeenCalledWith({ customPortraits: { Sera: 'managed-reference', Other: 'retained' } },
            { component: 'visual', chatId: 'original', expectedRevision: 5 });
        expect(original.value.customPortraits.Sera).toBe('old');
    });
    it('location attachments and intentional clears preserve unrelated entries', async () => {
        const editor = createVisualReferenceEditor({ field: 'customLocationImages', key: 'Ward' });
        await editor.apply('https://example.invalid/map.png');
        expect(services.persist).toHaveBeenCalledWith('https://example.invalid/map.png', 'original', 'loc__Ward');
        await editor.apply(null);
        expect(services.commit.mock.calls[1]).toEqual([{ customLocationImages: {} }, { component: 'visual', chatId: 'original', expectedRevision: 6 }]);
        expect(services.view.value.customPortraits).toEqual({ Sera: 'old', Other: 'retained' });
    });
    it('navigation during upload cannot mutate another campaign or the original mirror', async () => {
        const original = services.view;
        services.persist.mockImplementationOnce(async () => { services.identity = { ...services.identity, chatId: 'other' }; return 'managed-reference'; });
        await expect(createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' }).apply('image')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.commit).not.toHaveBeenCalled();
        expect(original.value.customPortraits.Sera).toBe('old');
    });
    it('navigation away and back invalidates the open editor', async () => {
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        services.signal.aborted = true;
        await expect(editor.apply('image')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.persist).not.toHaveBeenCalled();
    });
    it('an intervening visual write during upload fails closed', async () => {
        services.persist.mockImplementationOnce(async () => { services.view = { ...services.view, revision: 6 }; return 'managed-reference'; });
        await expect(createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' }).apply('image')).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(services.commit).not.toHaveBeenCalled();
    });
    it('failed commits leave the acknowledged view untouched and release the save lock', async () => {
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        const original = services.view;
        services.commit.mockRejectedValueOnce(new Error('Disk failure'));
        await expect(editor.apply(null)).rejects.toThrow('Disk failure');
        expect(services.view).toBe(original);
        await editor.apply(null);
        expect(services.view.value.customPortraits).toEqual({ Other: 'retained' });
    });
    it('overlapping approvals cannot race within one editor', async () => {
        let release;
        services.persist.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        const pending = editor.apply('image');
        await expect(editor.apply(null)).rejects.toThrow('already being saved');
        release('managed-reference');
        await pending;
        expect(services.commit).toHaveBeenCalledTimes(1);
    });
    it('reserved keys and unloaded campaigns are not writable targets', () => {
        expect(() => createVisualReferenceEditor({ field: 'customPortraits', key: '__proto__' })).toThrow(TypeError);
        services.identity.state = 'failed';
        expect(() => createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' })).toThrow(expect.objectContaining({ code: 'REVISION_CONFLICT' }));
    });
    it('attachment wrappers no longer mutate the flat settings facade or delete bytes before acknowledgement', () => {
        const body = fs.readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        for (const name of ['applyPortraitData', 'applyLocationImageData']) {
            const start = body.indexOf(`function ${name}(`);
            const implementation = body.slice(start, body.indexOf('\n}', start));
            expect(implementation).not.toMatch(/getSettings|persistVisualState|deletePortraitFile/);
            expect(implementation).toContain('.apply(src)');
        }
        const index = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
        expect(index).toContain('capturePortraitReferenceEditor(entityName)');
        expect(index).toContain('captureLocationReferenceEditor(normPath)');
    });
});
