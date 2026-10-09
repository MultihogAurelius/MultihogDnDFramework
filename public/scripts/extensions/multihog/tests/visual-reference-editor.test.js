import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
const services = vi.hoisted(() => ({ identity: {}, signal: {}, view: {}, commit: vi.fn(), persist: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: () => services.view, commitCampaignValues: services.commit }));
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
    it('submits inline bytes and the detached reference field in one campaign write', async () => {
        const original = services.view;
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        await editor.apply('data:image/png;base64,AQID');
        expect(services.persist).not.toHaveBeenCalled();
        expect(services.commit).toHaveBeenCalledWith({ customPortraits: { Sera: 'data:image/png;base64,AQID', Other: 'retained' } },
            { component: 'visual', chatId: 'original', expectedRevision: 5 });
        expect(original.value.customPortraits.Sera).toBe('old');
    });
    it('location attachments and intentional clears preserve unrelated entries', async () => {
        const editor = createVisualReferenceEditor({ field: 'customLocationImages', key: 'Ward' });
        await editor.apply('https://example.invalid/map.png');
        expect(services.persist).not.toHaveBeenCalled();
        await editor.apply(null);
        expect(services.commit.mock.calls[1]).toEqual([{ customLocationImages: {} }, { component: 'visual', chatId: 'original', expectedRevision: 6 }]);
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
        services.commit.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const editor = createVisualReferenceEditor({ field: 'customPortraits', key: 'Sera' });
        const pending = editor.apply('image');
        await expect(editor.apply(null)).rejects.toThrow('already being saved');
        release(services.view);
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
