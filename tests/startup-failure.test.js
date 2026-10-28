import fs from 'node:fs';
import path from 'node:path';
import { expect, test, jest } from '@jest/globals';
import { runApplicationStartup } from '../public/scripts/startup-failure.js';

test('startup success returns normally without touching the splash or reporting failure', async () => {
    const root = { querySelector: jest.fn() }, report = jest.fn();
    expect(await runApplicationStartup(async () => 'ready', { root, report })).toBe('ready');
    expect(root.querySelector).not.toHaveBeenCalled(); expect(report).not.toHaveBeenCalled();
});

test('startup failure is visible and rejects with its original cause, without continuing initialization', async () => {
    const message = { textContent: 'Initializing…', setAttribute: jest.fn() }, report = jest.fn(), failure = new ReferenceError('settings is not defined');
    await expect(runApplicationStartup(async () => { throw failure; }, { root: { querySelector: () => message }, report })).rejects.toBe(failure);
    expect(message.textContent).toContain('Initialization failed'); expect(message.setAttribute).toHaveBeenCalledWith('role', 'alert');
    expect(report).toHaveBeenCalledWith(failure);
    await expect(runApplicationStartup(async () => { throw failure; }, { root: { querySelector: () => null }, report })).rejects.toBe(failure);
    expect(fs.readFileSync(path.resolve('../public/script.js'), 'utf8')).toContain('await runApplicationStartup(firstLoadInit);');
});
