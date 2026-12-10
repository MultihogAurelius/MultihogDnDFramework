import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { checkInstallUpdate, createInstallUpdater } from '../src/multihog/install-update.js';

let directory;
let origin;
let install;

function git(cwd, ...args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function commit(cwd, message) {
    git(cwd, '-c', 'user.name=Multihog Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', message);
    return git(cwd, 'rev-parse', 'HEAD');
}

beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), 'multihog-install-update-'));
    origin = path.join(directory, 'origin');
    install = path.join(directory, 'install');
    mkdirSync(origin);
    git(origin, 'init', '-b', 'main');
    commit(origin, 'Initial Multihog commit');
    git(directory, 'clone', '--quiet', origin, install);
});

afterEach(() => {
    jest.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
});

test('checks the live fork even when origin/main is stale and leaves the checkout alone', async () => {
    const installedCommit = git(install, 'rev-parse', 'HEAD');
    await expect(checkInstallUpdate(install)).resolves.toBe('current');
    commit(origin, 'Fork update');
    git(install, 'remote', 'add', 'framework', path.join(directory, 'unreachable-framework'));
    git(install, 'remote', 'add', 'upstream', path.join(directory, 'unreachable-upstream'));
    writeFileSync(path.join(install, 'user-file'), 'local data');
    expect(git(install, 'rev-parse', 'origin/main')).toBe(installedCommit);

    await expect(checkInstallUpdate(install)).resolves.toBe('behind');
    expect(git(install, 'rev-parse', 'HEAD')).toBe(installedCommit);
    expect(git(install, 'status', '--short')).toBe('?? user-file');
    git(install, 'merge', '--ff-only', 'origin/main');
    await expect(checkInstallUpdate(install)).resolves.toBe('current');
});

test('distinguishes local commits and divergence from a fast-forward update', async () => {
    commit(install, 'Local work');
    await expect(checkInstallUpdate(install)).resolves.toBe('ahead');
    commit(origin, 'Separate fork work');
    await expect(checkInstallUpdate(install)).resolves.toBe('diverged');
    await expect(createInstallUpdater(install).apply()).resolves.toBe('diverged');
});

test('fetches a Multihog version tag created after its commit was pulled', async () => {
    const installedCommit = git(install, 'rev-parse', 'HEAD');
    git(origin, 'tag', 'multihog-v2026.12.1');
    git(origin, 'tag', 'unrelated-v1');

    await expect(checkInstallUpdate(install)).resolves.toBe('current');
    expect(git(install, 'tag', '--list')).toBe('multihog-v2026.12.1');
    expect(git(install, 'rev-parse', 'multihog-v2026.12.1')).toBe(installedCommit);
});

test('reports unavailable when origin cannot be checked or the branch tracks a different remote', async () => {
    git(install, 'remote', 'set-url', 'origin', path.join(directory, 'unreachable-origin'));
    await expect(checkInstallUpdate(install)).resolves.toBe('unavailable');
    git(install, 'remote', 'add', 'upstream', origin);
    git(install, 'fetch', 'upstream');
    git(install, 'branch', '--set-upstream-to=upstream/main');
    await expect(checkInstallUpdate(install)).resolves.toBe('unavailable');
});

test('shares concurrent pulls and reports the downloaded update until the server restarts', async () => {
    const updater = createInstallUpdater(install);
    const installedCommit = git(install, 'rev-parse', 'HEAD');
    const remoteCommit = commit(origin, 'First available update');
    writeFileSync(path.join(install, 'user-file'), 'local data');

    await expect(updater.check()).resolves.toBe('behind');
    expect(git(install, 'rev-parse', 'HEAD')).toBe(installedCommit);
    await expect(Promise.all([updater.apply(), updater.apply(), updater.check()])).resolves.toEqual(['updated', 'updated', 'updated']);
    expect(git(install, 'rev-parse', 'HEAD')).toBe(remoteCommit);
    expect(git(install, 'status', '--short')).toBe('?? user-file');

    commit(origin, 'Another update before restart');
    await expect(updater.apply()).resolves.toBe('updated');
    expect(git(install, 'rev-parse', 'HEAD')).toBe(remoteCommit);
    await expect(createInstallUpdater(install).check()).resolves.toBe('behind');
});

test('a pull blocked by a local edit leaves it in place and can be retried', async () => {
    const localFile = path.join(install, 'program.txt');
    const remoteFile = path.join(origin, 'program.txt');
    writeFileSync(remoteFile, 'Original\n');
    git(origin, 'add', 'program.txt');
    const baseline = commit(origin, 'Track a program file');
    git(install, 'pull', '--ff-only');
    const baselineContent = readFileSync(localFile);

    writeFileSync(localFile, 'Local edit\n');
    writeFileSync(remoteFile, 'Remote edit\n');
    git(origin, 'add', 'program.txt');
    const remoteCommit = commit(origin, 'Update the same file');
    const updater = createInstallUpdater(install);
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(updater.apply()).resolves.toBe('blocked');
    expect(readFileSync(localFile, 'utf8')).toBe('Local edit\n');
    expect(git(install, 'rev-parse', 'HEAD')).toBe(baseline);
    expect(git(install, 'stash', 'list')).toBe('');

    writeFileSync(localFile, baselineContent);
    await expect(updater.apply()).resolves.toBe('updated');
    expect(git(install, 'rev-parse', 'HEAD')).toBe(remoteCommit);
});
