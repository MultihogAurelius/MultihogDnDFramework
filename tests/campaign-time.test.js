import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@jest/globals';
import { formatCampaignTime } from '../src/multihog/campaign-time.js';
import { composeManualWorldPlan } from '../src/multihog/manual-world-plan.js';
import { parseInWorldTime } from '../public/scripts/extensions/multihog/memo-processor.js';

test('server time and manual World plans use only the targeted campaign scheduler', () => {
    const db = new DatabaseSync(':memory:');
    try {
        db.exec('CREATE TABLE multihog_components(scope_type TEXT,scope_id TEXT,component_name TEXT,payload TEXT,revision INTEGER)');
        const insert = db.prepare("INSERT INTO multihog_components VALUES('campaign',?,?,?,1)");
        for (const chatId of ['a', 'b']) insert.run(chatId, 'tracker', JSON.stringify({ currentMemo: '[TIME]\n04/10/2026, 14:30\n[/TIME]' }));
        insert.run('a', 'scheduler', JSON.stringify({ use24hTime: true, useDdMmYyFormat: true }));
        insert.run('b', 'scheduler', JSON.stringify({ use24hTime: false, useDdMmYyFormat: true }));
        const minutes = parseInWorldTime('04/10/2026, 14:30');
        expect(formatCampaignTime(db, 'a', minutes)).toBe('04/10/2026, 14:30');
        expect(formatCampaignTime(db, 'b', minutes)).toBe('04/10/2026, 02:30 PM');
        expect(composeManualWorldPlan(db, 'a', { mode: 'report' }).periodLabel).toBe('04/10/2026, 14:30');
        expect(composeManualWorldPlan(db, 'b', { mode: 'report' }).periodLabel).toBe('04/10/2026, 02:30 PM');
        expect(formatCampaignTime(db, 'missing', 870)).toBe('Day 1, 02:30 PM');
    } finally { db.close(); }
});
