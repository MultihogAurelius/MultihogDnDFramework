import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = file => readFileSync(new URL(file, import.meta.url), 'utf8');
describe('first-party image job architecture', () => {
    it('routes all automatic portrait and location writes through captured server targets', () => {
        const portraits = source('../portraits.js');
        for (const name of ['autoGeneratePartyPortraits', 'autoGenerateEnemyPortraits',
            'triggerBackgroundPortraitGeneration', 'triggerBackgroundLocationGeneration']) {
            const start = portraits.indexOf(`function ${name}(`);
            const body = portraits.slice(start, portraits.indexOf('\n}', start));
            expect(body).toContain('await resolveImageSubjectContext(');
            expect(body).toContain('context');
            expect(body).not.toContain('await applyPortraitData(');
            expect(body).not.toContain('await applyLocationImageData(');
        }
        expect(portraits).not.toContain('_imageGenQueue');
        expect(portraits).not.toContain('SlashCommandParser');
        expect(portraits).not.toContain('/imagine');
    });
    it('the browser client has no provider credential, live-chat lookup, outbox or recovery authority', () => {
        const client = source('../../../multihog/image-generation-client.js');
        for (const token of ['SillyTavern', 'getChatIdentity', 'localStorage', 'indexedDB', 'apiKey', 'Authorization', 'pollinations.ai']) {
            expect(client).not.toContain(token);
        }
        expect(client).toContain("request('/api/multihog/images/start'");
    });
    it('exposes persisted jobs for explicit review, retry and cancellation after a reload', () => {
        const ui = source('../../../multihog/image-jobs-ui.js');
        expect(ui).toContain('listImageJobs(chatId');
        expect(ui).toContain('controlImageJob(job, action');
        expect(ui).not.toContain('innerHTML');
        expect(source('../settings.html')).toContain('id="multihog_image_jobs"');
    });
});
