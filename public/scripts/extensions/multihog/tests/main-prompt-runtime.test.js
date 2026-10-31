import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
vi.mock('../narrative-hooks.js', () => ({ syncLocationMappingRuntime: vi.fn() }));
vi.mock('../../../../script.js', () => ({ getRequestHeaders: () => ({}) }));
import { createManagedMainRuntime } from '../../../multihog/main-prompt-runtime.js';

it('installs one resolver that always reads committed mode and template selection', async () => {
    let values = { diceFunctionTool: true, customSysprompt: false };
    const register = vi.fn(), notify = vi.fn(), syncMapping = vi.fn();
    const load = vi.fn(async () => ({ 'sysprompt.txt': 'modern', 'sysprompt_legacy.txt': 'legacy' }));
    const compose = vi.fn((template, state) => template + ':' + state.diceFunctionTool);
    const refresh = createManagedMainRuntime({ load, read: () => values, register, notify, syncMapping, compose });
    await refresh();
    expect(register).toHaveBeenCalledOnce(); expect(notify).not.toHaveBeenCalled();
    const resolve = register.mock.calls[0][0];
    expect(resolve()).toEqual({ content: 'modern:true', readOnly: true });
    values = { ...values, diceFunctionTool: false }; await refresh();
    expect(resolve()).toEqual({ content: 'legacy:false', readOnly: true });
    values = { ...values, customSysprompt: true }; expect(resolve()).toBeNull();
    expect(load).toHaveBeenCalledOnce(); expect(register).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce(); expect(syncMapping).toHaveBeenCalledTimes(2);
});
it('does not install a partial resolver when templates fail and allows a later retry', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('Missing template')).mockResolvedValue({ 'sysprompt.txt': 'ready' });
    const register = vi.fn(), notify = vi.fn();
    const refresh = createManagedMainRuntime({ load, read: () => ({}), register, notify, syncMapping: vi.fn() });
    await expect(refresh()).rejects.toThrow('Missing template');
    expect(register).not.toHaveBeenCalled(); expect(notify).not.toHaveBeenCalled();
    await refresh(); expect(register).toHaveBeenCalledOnce();
});
it('retires managed Main from installed runtime actions and never persists its derived text', () => {
    const runtime = readFileSync(new URL('../../../multihog/main-prompt-runtime.js', import.meta.url), 'utf8');
    const bridge = readFileSync(new URL('../src/app/runtime-bridge.js', import.meta.url), 'utf8');
    const entry = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    expect(bridge + entry).not.toContain('autoApplySysprompt');
    expect(runtime).not.toMatch(/saveSettings|localStorage|textarea|configureRuntimeActions/);
});
