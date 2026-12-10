import { simpleGit, CheckRepoActions } from 'simple-git';

/** @typedef {'current' | 'behind' | 'ahead' | 'diverged' | 'unavailable'} InstallUpdateStatus */
/** @typedef {InstallUpdateStatus | 'updated' | 'blocked'} InstallUpdateResult */

const BLOCKED_AMBIENT_ENV_KEYS = new Set(['editor', 'pager', 'prefix', 'ssh_askpass', 'visual']);

/** @param {NodeJS.ProcessEnv} env Ambient process environment */
function buildInstallGitEnv(env) {
    /** @type {Record<string, string>} */
    const filtered = {};
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) continue;
        const normalized = key.toLowerCase().trim();
        if (normalized.startsWith('git_') || BLOCKED_AMBIENT_ENV_KEYS.has(normalized)) continue;
        filtered[key] = value;
    }
    filtered.GIT_TERMINAL_PROMPT = '0';
    filtered.GCM_INTERACTIVE = 'never';
    return filtered;
}

/** @param {string} directory Multihog installation directory */
function installGit(directory) {
    return simpleGit({
        baseDir: directory,
        timeout: { block: 10_000 },
        allowEnvironment: ['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE'],
    }).env(buildInstallGitEnv(process.env));
}

/** @param {import('simple-git').SimpleGit} git Git client for the installation */
async function fetchOriginUpdate(git) {
    if (!await git.checkIsRepo(CheckRepoActions.IS_REPO_ROOT)) {
        throw new Error('Multihog is not installed in a Git checkout.');
    }

    const branch = (await git.raw(['symbolic-ref', '--quiet', 'HEAD'])).trim();
    const upstream = await git.raw(['for-each-ref', '--format=%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream)', branch]);
    const [remote, remoteRef, trackingRef] = upstream.trimEnd().split('\t');
    if (remote !== 'origin' || !remoteRef?.startsWith('refs/heads/') || !trackingRef?.startsWith('refs/remotes/origin/')) {
        throw new Error('The active branch does not track origin.');
    }

    const localCommit = await git.revparse(['HEAD']);
    await git.raw(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', 'origin',
        `+${remoteRef}:${trackingRef}`, 'refs/tags/multihog-v*:refs/tags/multihog-v*']);
    const remoteCommit = await git.revparse([trackingRef]);
    const counts = await git.raw(['rev-list', '--left-right', '--count', `${localCommit}...${remoteCommit}`]);
    const [ahead, behind] = counts.trim().split('\t').map(Number);
    /** @type {InstallUpdateStatus} */
    let status = ahead > 0 ? 'ahead' : 'current';
    if (behind > 0) {
        status = ahead > 0 ? 'diverged' : 'behind';
    }
    return { status, branch, localCommit, remoteCommit };
}

/**
 * Compare the installed commit with the live branch it tracks on the Multihog fork's origin.
 * @param {string} directory Multihog installation directory
 * @returns {Promise<InstallUpdateStatus>} Update status
 */
export async function checkInstallUpdate(directory) {
    try {
        const { status } = await fetchOriginUpdate(installGit(directory));
        return status;
    } catch {
        return 'unavailable';
    }
}

/**
 * Fetch and fast-forward to the verified origin commit.
 * @param {string} directory Multihog installation directory
 * @returns {Promise<InstallUpdateResult>} Outcome of the update request
 */
async function applyInstallUpdate(directory) {
    let git, update;
    try {
        git = installGit(directory);
        update = await fetchOriginUpdate(git);
    } catch {
        return 'unavailable';
    }
    if (update.status !== 'behind') return update.status;

    try {
        const branch = (await git.raw(['symbolic-ref', '--quiet', 'HEAD'])).trim();
        const localCommit = await git.revparse(['HEAD']);
        if (branch !== update.branch || localCommit !== update.localCommit) return 'blocked';

        await git.raw(['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', update.remoteCommit]);
        return 'updated';
    } catch (error) {
        console.warn('Multihog could not fast-forward the installation:', error.message);
        return 'blocked';
    }
}

/**
 * Share the update check and any active pull across requests for this server process.
 * @param {string} directory Multihog installation directory
 * @returns {{check: () => Promise<InstallUpdateResult>, apply: () => Promise<InstallUpdateResult>}} Installation updater
 */
export function createInstallUpdater(directory) {
    let lastCheck, pendingUpdate;
    let checkedAt = 0;
    let updated = false;

    return {
        async check() {
            while (pendingUpdate) await pendingUpdate;
            if (updated) return 'updated';
            if (!lastCheck || Date.now() - checkedAt >= 60_000) {
                checkedAt = Date.now();
                lastCheck = checkInstallUpdate(directory);
            }
            return lastCheck;
        },
        async apply() {
            if (updated) return 'updated';
            pendingUpdate ??= (async () => {
                await lastCheck;
                const result = await applyInstallUpdate(directory);
                updated = result === 'updated';
                return result;
            })().finally(() => {
                lastCheck = undefined;
                pendingUpdate = undefined;
            });
            return pendingUpdate;
        },
    };
}
