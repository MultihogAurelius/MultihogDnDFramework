import { beforeEach, expect, it, vi } from 'vitest';
const commands = vi.hoisted(() => []);
vi.mock('../../../slash-commands/SlashCommand.js', () => ({ SlashCommand: { fromProps: value => value } }));
vi.mock('../../../slash-commands/SlashCommandParser.js', () => ({ SlashCommandParser: { addCommandObject: value => commands.push(value) } }));
vi.mock('../../../slash-commands/SlashCommandArgument.js', () => ({ ARGUMENT_TYPE: { BOOLEAN: 'boolean' }, SlashCommandNamedArgument: { fromProps: value => value } }));
import { registerLayoutResetCommand } from '../../../multihog/layout-reset-command.js';
beforeEach(() => { commands.length = 0; });
it('requires an actual panel owner rather than registering an inert reset', () => {
    expect(() => registerLayoutResetCommand()).toThrow('panel owner'); expect(commands).toEqual([]);
});
it('binds immutable owner callbacks, awaits their result, and preserves quiet aliases', async () => {
    let finish;
    const original = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const other = vi.fn(async () => 'other panel');
    registerLayoutResetCommand(original); registerLayoutResetCommand(other);
    expect(commands[0]).toMatchObject({ name: 'multihogresetui', aliases: ['rpgresetui', 'rtresetui'] });
    const pending = commands[0].callback({ quiet: 'true' });
    expect(original).toHaveBeenCalledWith({ quiet: true }); expect(other).not.toHaveBeenCalled();
    finish('panel rebuilt'); expect(await pending).toBe('panel rebuilt');
    expect(await commands[1].callback({ quiet: 'false' })).toBe('other panel');
    expect(other).toHaveBeenCalledWith({ quiet: false });
});
it('surfaces owner failure to the command caller', async () => {
    registerLayoutResetCommand(async () => { throw new Error('mount failed'); });
    await expect(commands[0].callback({})).rejects.toThrow('mount failed');
});
