import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SshEnv } from '../src/forge/ssh.ts';
import { fillSubmodules } from '../src/git/submodule-fill.ts';
import { httpsRetryFor } from '../src/git/submodule-https-retry.ts';
import { ensureWorktree, initWorktreeSubmodules } from '../src/git/worktrees.ts';
import { cleanupTmp, makeRepo, sh, type TestRepo, tmp } from './helpers.ts';

cleanupTmp();

// card 22 (T22b): a submodule whose ssh url fails gets ONE https retry, for hosted forges only, with auth(<https url>).

const spec = {
  mode: 'create' as const,
  repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
  remoteUrlNormalized: 'x',
  baseBranch: 'main',
  branchName: 'aom/toy-1-x',
};

const SSH_URL = 'git@github.com:acme/core.git';
const HTTPS_URL = 'https://github.com/acme/core.git';

/** X (core) as a submodule of D (cloud) at `core`, with `.gitmodules` pointing at `url`. */
function twoRepos(url: string): { x: TestRepo; d: TestRepo } {
  const x = makeRepo();
  const d = makeRepo();
  sh(d.clone, 'git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', x.origin, 'core']);
  sh(d.clone, 'git', ['config', '--file', '.gitmodules', 'submodule.core.url', url]);
  sh(d.clone, 'git', ['add', '-A']);
  sh(d.clone, 'git', ['commit', '-m', 'add core']);
  sh(d.clone, 'git', ['push', 'origin', 'main']);
  sh(d.clone, 'git', ['config', '--remove-section', 'submodule.core']);
  return { x, d };
}

async function cardWorktree(d: TestRepo): Promise<string> {
  const path = join(tmp(), 'wt');
  await ensureWorktree({ repoPath: d.clone, roots: ['/'], spec, defaultPath: path });
  return path;
}

const gitPath = (wt: string, rel: string) =>
  sh(wt, 'git', ['rev-parse', '--path-format=absolute', '--git-path', rel]);

/**
 * The fill's credentials: the ssh url fails at once (no network); the "https" url is mapped onto the local origin of X,
 * and only `auth(<https url>)` carries that mapping, so a filled submodule proves the retry used auth(httpsUrl).
 */
function authFor(x: TestRepo, seen: string[]) {
  return async (url: string): Promise<{ args: string[]; env: Record<string, string> }> => {
    seen.push(url);
    if (url === HTTPS_URL)
      return {
        args: ['-c', 'protocol.file.allow=always', '-c', `url.${x.origin}.insteadOf=${HTTPS_URL}`],
        env: {},
      };
    return { args: [], env: { GIT_SSH_COMMAND: 'false' } };
  };
}

describe('fillSubmodules: the https retry after a failed ssh fill', () => {
  it('a failed ssh fill is retried once over https with auth(httpsUrl) and ends at the pin', async () => {
    const { x, d } = twoRepos(SSH_URL);
    const pinned = sh(d.clone, 'git', ['rev-parse', 'HEAD:core']);
    const wt = await cardWorktree(d);
    const seen: string[] = [];
    const asked: string[] = [];
    const fills = await initWorktreeSubmodules(wt, {
      findRepo: async () => undefined,
      auth: authFor(x, seen),
      httpsRetry: async (url) => {
        asked.push(url);
        return HTTPS_URL;
      },
    });
    expect(fills).toMatchObject([{ path: 'core', status: 'filled', pinned }]);
    expect(asked).toEqual([SSH_URL]);
    expect(seen).toEqual([SSH_URL, HTTPS_URL]);
    expect(sh(join(wt, 'core'), 'git', ['rev-parse', 'HEAD'])).toBe(pinned);
    // the retry wrote no config: the superproject still names the ssh url
    expect(sh(wt, 'git', ['config', '--file', '.gitmodules', 'submodule.core.url'])).toBe(SSH_URL);
    expect(sh(wt, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('a failed retry leaves nothing a later onlyUninitialised fill takes for "present"', async () => {
    const { x, d } = twoRepos(SSH_URL);
    const pinned = sh(d.clone, 'git', ['rev-parse', 'HEAD:core']);
    const wt = await cardWorktree(d);
    const failing = await initWorktreeSubmodules(wt, {
      findRepo: async () => undefined,
      auth: async () => ({ args: [], env: { GIT_SSH_COMMAND: 'false' } }),
      httpsRetry: async () => 'https://github.com/acme/missing.git',
    });
    expect(failing).toMatchObject([{ path: 'core', status: 'failed' }]);
    expect(failing[0]?.detail).toContain('over https');
    expect(existsSync(gitPath(wt, 'modules/core'))).toBe(false);
    expect(readdirSync(join(wt, 'core'))).toEqual([]);
    const later = await initWorktreeSubmodules(wt, {
      findRepo: async () => undefined,
      auth: authFor(x, []),
      httpsRetry: async () => HTTPS_URL,
    });
    expect(later).toMatchObject([{ path: 'core', status: 'filled', pinned }]);
  });

  it('an ssh fill that works is never retried', async () => {
    const { x, d } = twoRepos(SSH_URL);
    const wt = await cardWorktree(d);
    const asked: string[] = [];
    const fills = await initWorktreeSubmodules(wt, {
      findRepo: async () => undefined,
      // the "ssh" url itself works here (mapped onto the local origin)
      auth: async (): Promise<{ args: string[]; env: Record<string, string> }> => ({
        args: ['-c', 'protocol.file.allow=always', '-c', `url.${x.origin}.insteadOf=${SSH_URL}`],
        env: {},
      }),
      httpsRetry: async (url) => {
        asked.push(url);
        return HTTPS_URL;
      },
    });
    expect(fills).toMatchObject([{ path: 'core', status: 'filled' }]);
    expect(asked).toEqual([]);
  });

  it('without httpsRetry (deploy fills pass none) a failed ssh fill stays failed', async () => {
    const { d } = twoRepos(SSH_URL);
    const wt = await cardWorktree(d);
    const fills = await fillSubmodules(
      wt,
      {
        findRepo: async () => undefined,
        auth: async () => ({ args: [], env: { GIT_SSH_COMMAND: 'false' } }),
      },
      { stopOnFirstError: true },
    );
    expect(fills).toMatchObject([{ path: 'core', status: 'failed' }]);
    expect(fills[0]?.detail).not.toContain('over https');
  });
});

describe('httpsRetryFor', () => {
  const ssh = (hosts: Record<string, unknown> = {}): SshEnv =>
    ({ settings: { get: (h: string) => hosts[h] }, knownHosts: '/nonexistent' }) as unknown as SshEnv;
  const loggedIn =
    (x: TestRepo) =>
    async (url: string): Promise<{ args: string[]; env: Record<string, string> }> =>
      url === HTTPS_URL
        ? {
            args: ['-c', 'protocol.file.allow=always', '-c', `url.${x.origin}.insteadOf=${HTTPS_URL}`],
            env: {},
          }
        : { args: [], env: {} };
  const loggedOut = async () => ({
    args: ['-c', `url.file:///nonexistent/repo.git.insteadOf=${HTTPS_URL}`],
    env: {},
  });

  it('gives the https url for GitHub over ssh when the https login works', async () => {
    const x = makeRepo();
    expect(await httpsRetryFor(SSH_URL, { ssh: ssh(), auth: loggedIn(x) })).toBe(HTTPS_URL);
    expect(await httpsRetryFor('ssh://git@github.com/acme/core.git', { ssh: ssh(), auth: loggedIn(x) })).toBe(
      HTTPS_URL,
    );
  });

  it.each([
    ['the UAT loopback remote (plain git)', 'ssh://uat-git@127.0.0.1/srv/uat-git/test.git'],
    ['a gitolite host (plain git)', 'git@gitolite.example:core.git'],
    ['a Bitbucket Data Center port form', 'ssh://git@host:7999/a/b.git'],
    ['a port form on a forge host', 'ssh://git@github.com:2222/acme/core.git'],
    ['an https url (nothing to retry)', HTTPS_URL],
  ])('gives undefined for %s', async (_what, url) => {
    let asked = 0;
    const r = await httpsRetryFor(url, {
      ssh: ssh(),
      auth: async () => {
        asked++;
        return { args: [], env: {} };
      },
    });
    expect(r).toBeUndefined();
    expect(asked).toBe(0);
  });

  it('gives undefined for a host with an ssh setting on this workstation', async () => {
    const x = makeRepo();
    expect(
      await httpsRetryFor(SSH_URL, { ssh: ssh({ 'github.com': { default: 'ssh' } }), auth: loggedIn(x) }),
    ).toBeUndefined();
  });

  it('gives undefined when the https login does not work (gh not logged in)', async () => {
    expect(await httpsRetryFor(SSH_URL, { ssh: ssh(), auth: loggedOut })).toBeUndefined();
  });

  it('gives undefined with no credential at all, even when the repository answers without one (public)', async () => {
    const x = makeRepo();
    // an "anonymous" auth: no args, no env; the url still resolves (mapped through the test's git config)
    const prev = process.env.GIT_CONFIG_COUNT;
    process.env.GIT_CONFIG_COUNT = '2';
    process.env.GIT_CONFIG_KEY_0 = `url.${x.origin}.insteadOf`;
    process.env.GIT_CONFIG_VALUE_0 = HTTPS_URL;
    process.env.GIT_CONFIG_KEY_1 = 'protocol.file.allow';
    process.env.GIT_CONFIG_VALUE_1 = 'always';
    try {
      expect(
        await httpsRetryFor(SSH_URL, { ssh: ssh(), auth: async () => ({ args: [], env: {} }) }),
      ).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG_COUNT;
      else process.env.GIT_CONFIG_COUNT = prev;
      for (const k of ['GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1'])
        delete process.env[k];
    }
  });
});
