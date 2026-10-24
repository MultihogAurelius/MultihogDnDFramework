import { describe, expect, it, vi } from 'vitest';
vi.mock('../state-manager.js', () => ({ getSettings: () => { throw new Error('Pure quest views cannot read mutable settings.'); } }));
import { computeFrustration, renderQuestsAsPlainText } from '../quests.js';

const quest = Object.freeze({ title: 'Deliver the letter', giver_name: 'Sera', giver_location: 'Ward', status: 'active',
    accepted_time: '08:00 AM, Day 1', deadline_time: '08:00 AM, Day 3', frustration_coefficient: 1,
    objectives: Object.freeze([Object.freeze({ text: 'Deliver it', status: 'active', required: true })]), rewards: Object.freeze(['10 GP']) });

describe('explicit pure quest views', () => {
    it('retains the before/at/after-deadline calculation without settings or mutation', () => {
        expect(computeFrustration(quest, '08:00 AM, Day 1')).toBe(-1);
        expect(computeFrustration(quest, '08:00 AM, Day 2')).toBe(-0.5);
        expect(computeFrustration(quest, '08:00 AM, Day 3')).toBe(0);
        expect(computeFrustration(quest, '08:00 AM, Day 4')).toBe(0.5);
        expect(quest.status).toBe('active');
    });
    it('takes rendering policy explicitly instead of a hidden current campaign', () => {
        const plain = renderQuestsAsPlainText([quest], '08:00 AM, Day 2');
        expect(plain).toContain('Deliver the letter'); expect(plain).not.toContain('Ahead of Schedule');
        expect(renderQuestsAsPlainText([quest], '08:00 AM, Day 2', { questsDeadlines: true })).toContain('Ahead of Schedule');
        expect(renderQuestsAsPlainText([quest], '08:00 AM, Day 2', { questsFrustration: true })).toContain('Very Pleased');
    });
    it('keeps emergent and completed quest rules independent of browser globals', () => {
        expect(computeFrustration({ ...quest, emergent: true }, '08:00 AM, Day 4')).toBeNull();
        expect(renderQuestsAsPlainText([{ ...quest, status: 'completed' }], '08:00 AM, Day 4')).toBe('');
        expect(renderQuestsAsPlainText([], '08:00 AM, Day 4')).toBe('');
    });
});
