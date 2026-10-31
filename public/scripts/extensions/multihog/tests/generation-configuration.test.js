import { expect, it, vi } from 'vitest';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { readAgentConnection, readGenerationConfiguration } from '../../../multihog/generation-configuration.js';
import { AGENT_CONNECTION_BINDINGS } from '../../../generation-client.js';

it('reads only the chosen agents connection fields and normalizes its existing token limit', () => {
    for (const [kind, keys] of Object.entries(AGENT_CONNECTION_BINDINGS)) {
        const read = vi.fn((_component, { fields }) => ({ scopeId: 'current', value: { [keys[0]]: 'profile',
            [keys[1]]: kind + '-profile', [keys[2]]: 'Preset', [fields.at(-1)]: 12345 } }));
        expect(readAgentConnection(kind, { read })).toEqual({ connectionSource: 'profile', connectionProfileId: kind + '-profile',
            completionPresetId: 'Preset', maxTokens: 12345 });
        expect(read.mock.calls[0][1].fields).toHaveLength(4);
        expect(read.mock.calls[0][1].fields.slice(0, 3)).toEqual(keys);
    }
});
it('captures generation bindings and combat memo from owning component views', () => {
    const read = vi.fn((component, options) => ({ scopeId: component === 'global-config' ? 'current' : options.chatId,
        value: component === 'global-config' ? { enabled: true, combatProfileAutoSwitch: true, routerConnectionProfileId: 'lore' }
            : { currentMemo: '[COMBAT]Round 1[/COMBAT]' } }));
    const settings = readGenerationConfiguration({ read, identity: () => ({ state: 'loaded', chatId: 'captured' }) });
    expect(settings).toMatchObject({ enabled: true, routerConnectionProfileId: 'lore', currentMemo: '[COMBAT]Round 1[/COMBAT]' });
    expect(Object.isFrozen(settings)).toBe(true);
    expect(read.mock.calls[1]).toEqual(['tracker', { chatId: 'captured', fields: ['currentMemo'] }]);
    expect(read.mock.calls[0][1].fields).not.toContain('systemPromptTemplate');
    expect(read.mock.calls[0][1].fields).not.toContain('customFields');
});
it('preserves architect fallback, floor and explicitly larger output limits', () => {
    for (const [input, output] of [[undefined, 25000], [500, 1000], [30000, 30000]]) {
        expect(readAgentConnection('map-architect', { read: () => ({ scopeId: 'current', value: { mapArchitectMaxTokens: input } }) }).maxTokens).toBe(output);
    }
});
it('rejects unloaded or mismatched authority instead of manufacturing a profile snapshot', () => {
    const read = vi.fn(() => ({ scopeId: 'other', value: {} }));
    expect(() => readGenerationConfiguration({ read, identity: () => ({ state: 'failed' }) })).toThrow('loaded generation campaign');
    expect(read).not.toHaveBeenCalled();
    expect(() => readAgentConnection('unknown', { read })).toThrow('Unknown first-party agent');
    expect(() => readAgentConnection('state-tracker', { read })).toThrow('authority is not loaded');
    expect(() => readGenerationConfiguration({ read, identity: () => ({ state: 'loaded', chatId: 'chat' }) })).toThrow('configuration scope changed');
});
