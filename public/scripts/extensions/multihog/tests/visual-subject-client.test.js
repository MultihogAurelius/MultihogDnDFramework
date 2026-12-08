import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
const services = vi.hoisted(() => ({ identity: {}, signal: {}, views: {} }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: () => services.identity, getChatViewSignal: () => services.signal }));
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: name => services.views[name] }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }));
import { resolveImageSubjectContext } from '../../../multihog/visual-subject-client.js';

describe('automatic image subject capture', () => {
    const subjectId = '756dd3f3-d3a7-4c82-a1f6-f9c101fc3f22';
    let result;
    beforeEach(() => {
        services.identity = { state: 'loaded', chatId: 'original', revision: 3, loadToken: 'loaded-token' };
        services.signal = { aborted: false };
        services.views = { 'global-config': { revision: 1, value: { pollinationsModel: 'flux', portraitGeneratorSource: 'pollinations' } },
            'campaign-config': { scopeId: 'original', revision: 2 }, tracker: { scopeId: 'original', revision: 4 }, visual: { scopeId: 'original', revision: 5 } };
        result = { chatId: 'original', chatRevision: 3, visualRevision: 5,
            subject: { id: subjectId, checksum: 'a'.repeat(64), trackerRevision: 4, campaignRevision: 2 } };
        vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => ({ ok: true, json: async () => result })));
    });
    afterEach(() => vi.unstubAllGlobals());
    it.each(['character', 'npc', 'location'])('resolves %s once and queues only its immutable identity', async kind => {
        result.subject.field = kind === 'location' ? 'customLocationImages' : 'customPortraits';
        const context = await resolveImageSubjectContext({ kind, label: 'Sera' });
        expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ chatId: 'original', expectedRevision: 3, loadToken: 'loaded-token', selector: { kind, label: 'Sera' } });
        expect(context).toEqual({ chatId: 'original', expectedChatRevision: 3, expectedVisualRevision: 5,
            target: { subjectId, subjectChecksum: 'a'.repeat(64) }, imageType: kind === 'location' ? 'location' : 'portrait',
            model: 'flux', source: 'pollinations' });
        expect(context.target).not.toHaveProperty('key');
        expect(Object.isFrozen(context)).toBe(true);
        expect(Object.isFrozen(context.target)).toBe(true);
    });
    it('failed or incomplete loads cannot resolve an image target', async () => {
        services.identity.state = 'failed';
        await expect(resolveImageSubjectContext({ kind: 'npc', label: 'Sera' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('navigation away and back during resolution cannot revive the old view', async () => {
        fetch.mockImplementationOnce(async () => { services.signal.aborted = true; return { ok: true, json: async () => result }; });
        await expect(resolveImageSubjectContext({ kind: 'npc', label: 'Sera' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });
    it('in-place identity mutation during resolution cannot redirect the captured subject', async () => {
        fetch.mockImplementationOnce(async () => { services.identity.chatId = 'other'; return { ok: true, json: async () => result }; });
        await expect(resolveImageSubjectContext({ kind: 'npc', label: 'Sera' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
        expect(JSON.parse(fetch.mock.calls[0][1].body).chatId).toBe('original');
    });
    it.each(['global-config', 'campaign-config', 'tracker', 'visual'])('changed %s revisions reject late resolution', async component => {
        fetch.mockImplementationOnce(async () => { services.views[component] = { ...services.views[component], revision: 99 }; return { ok: true, json: async () => result }; });
        await expect(resolveImageSubjectContext({ kind: 'npc', label: 'Sera' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });
    it('a newer server visual revision is not silently adopted', async () => {
        result.visualRevision++;
        await expect(resolveImageSubjectContext({ kind: 'npc', label: 'Sera' })).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    });
    it('ambiguous subjects and malformed server identities do not queue work', async () => {
        fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: 'Select a compact ID.', code: 'VISUAL_SUBJECT_AMBIGUOUS' }) });
        await expect(resolveImageSubjectContext({ kind: 'npc', label: 'Sera' })).rejects.toMatchObject({ code: 'VISUAL_SUBJECT_AMBIGUOUS' });
        result.subject.id = 'name-is-not-an-id';
        await expect(resolveImageSubjectContext({ kind: 'npc', label: 'Sera' })).rejects.toThrow('valid image subject');
    });
    it('automatic portrait and location producers no longer construct name-keyed image targets', () => {
        const body = fs.readFileSync(new URL('../portraits.js', import.meta.url), 'utf8');
        expect(body).not.toMatch(/captureImageContext\('custom(?:Portraits|LocationImages)'/);
        expect(body.match(/await resolveImageSubjectContext\(/g)).toHaveLength(4);
    });
});
