import { expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { readDicePolicy, readLoreCommandPolicy } from '../../../multihog/narrative-policy.js';

function fixture(state = 'loaded') {
    const identity = () => ({ state, chatId: 'campaign' });
    const read = vi.fn((component, options) => ({ scopeId: component === 'global-config' ? 'current' : options.chatId,
        revision: 3, value: component === 'global-config' ? { legacyDiceNaming: true, enabled: true, routerEnabled: true }
            : { diceD100Mode: true, routerDirectLookback: 0 } }));
    return { identity, read };
}
it('reads only owning dice fields and returns an immutable policy', () => {
    const f = fixture(), policy = readDicePolicy(f);
    expect(policy).toEqual({ legacyDiceNaming: true, diceD100Mode: true });
    expect(Object.isFrozen(policy)).toBe(true);
    expect(f.read.mock.calls).toEqual([
        ['global-config', { fields: ['legacyDiceNaming'] }],
        ['campaign-config', { chatId: 'campaign', fields: ['diceD100Mode'] }],
    ]);
});
it('does not access campaign documents before a chat has loaded', () => {
    for (const state of ['unloaded', 'failed', 'loading']) {
        const f = fixture(state);
        expect(readDicePolicy(f).diceD100Mode).toBe(false);
        expect(readLoreCommandPolicy(f)).toMatchObject({ enabled: false, routerEnabled: false });
        expect(f.read.mock.calls.every(([component]) => component === 'global-config')).toBe(true);
    }
});
it('preserves zero direct lookback and rejects a mismatched campaign view', () => {
    const f = fixture();
    expect(readLoreCommandPolicy(f).routerDirectLookback).toBe(0);
    f.read.mockImplementation(() => ({ scopeId: 'other', value: {} }));
    expect(() => readDicePolicy(f)).toThrow('dice campaign is not loaded');
    expect(() => readLoreCommandPolicy(f)).toThrow('Lorebook command campaign is not loaded');
});
it('retires browser scheduler state and the narrative settings facade', () => {
    const hooks = readFileSync(new URL('../narrative-hooks.js', import.meta.url), 'utf8');
    const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const runtime = readFileSync(new URL('../src/app/runtime-state.js', import.meta.url), 'utf8');
    expect(hooks).not.toMatch(/getSettings\(|resetRouterTick|_routerAutoTick|_pendingKeywordTriggered|routerLastRunChatLength\s*=/);
    expect(entry + runtime).not.toMatch(/resetRouterAutoTick|resetRouterTick|installSwipeSchedulerDebug|getRouterSchedulerInternals/);
    expect(existsSync(new URL('../swipe-scheduler-debug.js', import.meta.url))).toBe(false);
    expect(existsSync(new URL('../src/state/settings-ref.js', import.meta.url))).toBe(false);
});
