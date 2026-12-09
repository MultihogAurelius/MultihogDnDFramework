import { beforeEach, expect, it, vi } from 'vitest';
const sections = vi.hoisted(() => []);
vi.mock('../../../../script.js', () => ({ substituteParams: text => text.replaceAll('{{user}}', 'Sera') }));
vi.mock('../../../multihog/campaign-records-view.js', () => ({ readCardSections: () => sections }));
vi.mock('../memo-processor.js', () => ({ escapeHtml: text => text.replaceAll('<', '&lt;') }));
vi.mock('../renderer.js', () => ({ escapeHtmlWithColor: text => text.replaceAll('<', '&lt;') }));
vi.mock('../dungeon-reality.js', () => ({ stripDungeonMapSection: text => text.replace('[MAP]private map[/MAP]', '') }));
import { renderSectionsHtml } from '../../../multihog/card-sections-view.js';
beforeEach(() => { sections.length = 0; });
it('renders configured identity sections with display macros without changing source content', () => {
    sections.push({ name: 'Oath', icon: '⚔️', color: '#123456' });
    const content = '[CORE]Oath: Guard {{user}} <unsafe>[/CORE]';
    const html = renderSectionsHtml(content);
    expect(html).toContain('⚔️'); expect(html).toContain('#123456');
    expect(html).toContain('Guard Sera &lt;unsafe>'); expect(content).toContain('{{user}}');
});
it('keeps campaign history separate and omits it when exporting library identity', () => {
    const content = '[CORE]Personality: Quiet[/CORE]\n[Day 1] Met {{user}}';
    expect(renderSectionsHtml(content)).toContain('Met Sera');
    expect(renderSectionsHtml(content, false, { omitDynamic: true })).not.toContain('Met Sera');
});
it('renders structured fields on their own and keeps labeled lines within their saved field', () => {
    const fields = [
        { key: 'Species', value: 'Human' },
        { key: 'Oath & Duty', value: 'Guard {{user}} <unsafe>\nPersonality: private note' },
    ];
    const identity = renderSectionsHtml('', false, { fields });
    expect(identity).toContain('Species');
    expect(identity).toContain('Oath & Duty');
    expect(identity).toContain('Guard Sera &lt;unsafe><br>Personality: private note');
    expect(identity).not.toContain('Campaign History');
    const withHistory = renderSectionsHtml('[Day 1] Spoke to {{user}}', false, { fields });
    expect(withHistory).toContain('Campaign History');
    expect(withHistory).toContain('Spoke to Sera');
});
it('omits embedded map content and relationship scalar rows from readable identity', () => {
    const html = renderSectionsHtml('[CORE]Personality: Quiet\nFriendship/Rapport: 4\nAffection/Interest: 2\n[MAP]private map[/MAP][/CORE]');
    expect(html).toContain('Quiet'); expect(html).not.toContain('private map');
    expect(html).not.toContain('Friendship/Rapport'); expect(html).not.toContain('Affection/Interest');
});
