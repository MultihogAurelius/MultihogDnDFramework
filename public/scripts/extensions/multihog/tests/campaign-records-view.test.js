import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { stateAuthorityForKey } from '../../../multihog/schema-registry.js';
vi.mock('../src/state/sqlite-state-store.js', () => ({ readStateComponent: vi.fn() }));
vi.mock('../../../chat-state-client.js', () => ({ getChatIdentity: vi.fn() }));
import { readCampaignRecordsView, readNpcRelationshipView, readNpcRelationship, readCardSections, readLocationMappingPreferences } from '../../../multihog/campaign-records-view.js';

it('reads immutable compact-ID relationship values without initializing manifest handlers', () => {
    const read = vi.fn((component, options) => ({ scopeId: options.chatId,
        value: component === 'tracker' ? { npcRelationshipValues: { 'NPC:3': { friendship: -2 } } } : {} }));
    const options = { read, identity: () => ({ state: 'loaded', chatId: 'original' }) };
    expect(readNpcRelationship('NPC:3', options)).toEqual({ friendship: -2, affection: 0 });
    expect(readNpcRelationship('NPC:4', options)).toEqual({ friendship: 0, affection: 0 });
    expect(Object.isFrozen(readNpcRelationship('NPC:3', options))).toBe(true);
});
it('Campaign Records and relationship rendering use declared acknowledged fields without prompts/maps/scheduler payloads', () => {
    const read = vi.fn((component, options) => ({ scopeId: component === 'global-config' ? 'current' : options.chatId,
        value: Object.fromEntries(options.fields.map(field => [field, field === 'npcRelationshipValues' ? { 'NPC:3': { friendship: 1 } } : null])) }));
    const value = readCampaignRecordsView({ read, identity: () => ({ state: 'loaded', chatId: 'chat' }), visual: () => ({ playerCharacter: { name: 'Sera' } }) });
    expect(Object.isFrozen(value)).toBe(true); expect(value.npcRelationshipValues['NPC:3'].friendship).toBe(1);
    expect(read.mock.calls.map(([component]) => component)).toEqual(['global-config', 'tracker', 'campaign-config']);
    expect(read.mock.calls.flatMap(([, options]) => options.fields)).not.toEqual(expect.arrayContaining(['currentMemo', 'systemPromptTemplate', 'dungeonMap']));
});
it.each(['unloaded', 'failed'])('never reads campaign state while chat is %s', state => {
    const read = vi.fn(() => ({ value: { enabled: true } })), options = { read, identity: () => ({ state, chatId: 'old' }) };
    expect(readNpcRelationshipView(options)).toMatchObject({ npcRelationshipBars: false, npcRelationshipValues: {}, routerCampaignPrefix: '' });
    expect(readLocationMappingPreferences(options).enabled).toBe(false);
    expect(read.mock.calls.every(([component]) => component === 'global-config')).toBe(true);
});
it('reads only the requested identity sections and rejects a foreign campaign scope', () => {
    const read = vi.fn(() => ({ scopeId: 'wrong', value: { pcCoreSections: [{ name: 'Oath' }] } }));
    expect(readCardSections(true, { read })).toEqual([{ name: 'Oath' }]); expect(read.mock.calls[0][1]).toEqual({ fields: ['pcCoreSections'] });
    expect(() => readNpcRelationshipView({ read, identity: () => ({ state: 'loaded', chatId: 'chat' }) })).toThrow('scope changed');
});
it('panel literal component reads request registered fields and relationship rendering has no implicit settings fallback', () => {
    const source = (readFileSync(new URL('../src/ui/panel/panel-builder.js', import.meta.url), 'utf8') + '\n' + readFileSync(new URL('../src/ui/panel/campaign-records-controller.js', import.meta.url), 'utf8'));
    for (const match of source.matchAll(/readStateComponent\('([^']+)',\s*\{[^}]*fields:\s*\[([^\]]*)\]/g)) {
        for (const [, field] of match[2].matchAll(/'([^']+)'/g)) expect(stateAuthorityForKey(field), field).toBe(match[1]);
    }
    expect(source).not.toMatch(/getNpcRelationshipMax\(\)/);
    expect(source).not.toMatch(/persistOwnedFields\(\['npcRelationship(?:Values|Log)'\]/);
    expect(readFileSync(new URL('../../../multihog/npc-detail-dialog.js', import.meta.url), 'utf8')).toContain('bindNpcRelationshipControls(popupDom, relationshipEditor');
    expect(source).toContain("showPlayerCardDetail(false, { editor: pcEditor })");
    expect(source).toContain('s.paused ?'); expect(source).not.toContain('trackerPaused');
});
