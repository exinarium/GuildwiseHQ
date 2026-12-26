import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyCommand, deleteRootsFor, type GuardConfig } from '../src/devops/guard.ts';
import { GitHubForge } from '../src/forge/github.ts';
import { type HostAccess, memoryAccessStore } from '../src/forge/github-access.ts';
import {
  ghLoginArgs,
  ghPlan,
  privateCredentialHelper,
  privateGhDoctorLine,
  privateGhEnv,
  privateGhPaths,
  privateGhSignOut,
} from '../src/forge/private-gh.ts';
import {
  bindRepoLimit,
  LIMIT_LABELS,
  type LimitMode,
  privateGhFor,
  RepoLimitError,
  resolveCreateName,
} from '../src/forge/repo-limit.ts';
import type { ForgeEnv } from '../src/forge/types.ts';
import { pushFrom } from '../src/git/merge-repo.ts';
import { ghFailReason, ghFailWords, parseGhDeviceWithFailures } from '../src/integrations/github.ts';
import { RepoCloner } from '../src/repo/clone.ts';
import type { ExecResult, Executor } from '../src/toolchain/exec.ts';

/** An executor that fails the test when anything is spawned: a refusal must come before the network. */
class NoSpawn implements Executor {
  readonly calls: string[] = [];
  async run(cmd: string, args: string[]): Promise<ExecResult> {
    this.calls.push(`${cmd} ${args.join(' ')}`);
    throw new Error(`spawned ${cmd} ${args.join(' ')}`);
  }
}

function entry(mode: LimitMode, over: Partial<HostAccess> = {}): HostAccess {
  return {
    connected: true,
    account: { login: 'sam', id: 7 },
    limit: { mode, repos: mode === 'chosen' ? [{ fullName: 'acme/picked' }] : [] },
    created: [{ fullName: 'sam/made-here' }],
    owners: ['sam', 'acme'],
    defaultOwner: 'sam',
    updatedAt: '2026-12-16T00:00:00Z',
    ...over,
  };
}

function bind(mode: LimitMode, over: Partial<HostAccess> = {}) {
  const store = memoryAccessStore({
    kind: 'ok',
    access: { version: 1, hosts: { 'github.com': entry(mode, over) } },
  });
  bindRepoLimit(store, "Sam's PC", privateGhPaths('/home/sam/.aom-runner'));
  return store;
}

afterEach(() => bindRepoLimit(null));

const ROOT = '/home/u/.aom-runner';
const cfg = (): GuardConfig => ({
  sessionRef: 'shift-1',
  kind: 'shift',
  deleteRoots: deleteRootsFor(ROOT, '/tmp'),
  home: '/home/u',
  protectedBranches: [],
  approvedCommands: [],
});
const CWD = `${ROOT}/worktrees/TOY-ab12cd34/TOY-1`;
const originOutside = { originUrl: () => 'https://github.com/acme/secret.git' };

describe('agent shell commands against the limit', () => {
  it('refuses git push and gh repo clone outside the limit, naming the repository and the limit', () => {
    for (const mode of ['created', 'chosen'] as const) {
      bind(mode);
      const push = classifyCommand('git push https://github.com/acme/secret.git main', cfg(), CWD, {});
      expect(push).toMatchObject({ decision: 'refused', rule: 'repo_limit' });
      expect(push.reason).toContain('acme/secret is outside where the team may work on GitHub');
      const clone = classifyCommand('gh repo clone acme/secret', cfg(), CWD, {});
      expect(clone).toMatchObject({ decision: 'refused', rule: 'repo_limit' });
      expect(classifyCommand('git clone git@github.com:acme/secret.git', cfg(), CWD, {}).decision).toBe(
        'refused',
      );
      expect(classifyCommand('gh repo create acme/new --private', cfg(), CWD, {}).decision).toBe('refused');
      expect(classifyCommand('git push origin main', cfg(), CWD, originOutside).decision).toBe('refused');
    }
  });

  it('allows them inside the limit, and every repository under limit all', () => {
    bind('created');
    expect(
      classifyCommand('git push https://github.com/sam/made-here.git main', cfg(), CWD, {}).decision,
    ).toBe('allowed');
    expect(classifyCommand('gh repo create sam/new --private', cfg(), CWD, {}).decision).toBe('allowed');
    bind('all');
    expect(classifyCommand('gh repo clone acme/secret', cfg(), CWD, {}).decision).toBe('allowed');
    expect(classifyCommand('git push origin main', cfg(), CWD, originOutside).decision).toBe('allowed');
  });

  it('leaves other hosts, local remotes and legacy mode alone', () => {
    bind('created');
    expect(classifyCommand('git push https://gitlab.com/acme/secret.git main', cfg(), CWD, {}).decision).toBe(
      'allowed',
    );
    expect(classifyCommand('git push /srv/repos/x.git main', cfg(), CWD, {}).decision).toBe('allowed');
    bindRepoLimit(null);
    expect(classifyCommand('gh repo clone acme/secret', cfg(), CWD, {}).decision).toBe('allowed');
  });
});

describe('GitHubForge against the limit', () => {
  const env = (exec: Executor): ForgeEnv => ({ exec, processEnv: {} }) as unknown as ForgeEnv;

  for (const mode of ['created', 'chosen', 'all'] as const) {
    it(`limit ${mode}: a create for an owner outside it is refused before gh runs`, async () => {
      bind(mode);
      const exec = new NoSpawn();
      await expect(
        new GitHubForge(env(exec)).createRepo({ fullName: 'stranger/new', private: true }),
      ).rejects.toBeInstanceOf(RepoLimitError);
      expect(exec.calls).toEqual([]);
    });
  }

  it('refuses the clone credential for a repository outside the limit, before any process', async () => {
    bind('created');
    const exec = new NoSpawn();
    await expect(new GitHubForge(env(exec)).gitAuth('https://github.com/acme/secret.git')).rejects.toThrow(
      /acme\/secret is outside/,
    );
    const a = await new GitHubForge(env(exec)).gitAuth('https://github.com/sam/made-here.git');
    expect(a.args.join(' ')).toContain("GH_CONFIG_DIR='/home/sam/.aom-runner/secrets/gh'");
    expect(exec.calls).toEqual([]);
  });

  it('after disconnect, every operation gets the not-connected message', async () => {
    bind('all', { connected: false });
    await expect(
      new GitHubForge(env(new NoSpawn())).gitAuth('https://github.com/sam/made-here.git'),
    ).rejects.toThrow("GitHub is not connected on Sam's PC. Connect it in Settings > Code hosting.");
  });
});

describe('default owner', () => {
  it('fills a bare name with the default owner, and asks for one when there is none', () => {
    bind('created');
    expect(resolveCreateName('web')).toEqual({ ok: true, name: 'sam/web' });
    expect(resolveCreateName('acme/web')).toEqual({ ok: true, name: 'acme/web' });
    bind('created', { defaultOwner: undefined });
    expect(resolveCreateName('web')).toEqual({
      ok: false,
      message: 'Pick where new repositories are created in Settings > Code hosting.',
    });
    bindRepoLimit(null);
    expect(resolveCreateName('web')).toEqual({ ok: true, name: 'web' });
  });
});

describe('the private gh', () => {
  it('lives in the data dir, with its own config, and is used only for hosts with a record', () => {
    expect(privateGhPaths('/d')).toEqual({
      root: '/d/tools/gh',
      bin: '/d/tools/gh/2.107.0/bin/gh',
      configDir: '/d/secrets/gh',
    });
    bind('created');
    expect(privateGhFor('github.com')?.bin).toBe('/home/sam/.aom-runner/tools/gh/2.107.0/bin/gh');
    expect(privateGhFor('ghe.example.com')).toBeNull();
    bindRepoLimit(null);
    expect(privateGhFor('github.com')).toBeNull();
  });

  it('never inherits a user-wide gh setup', () => {
    const env = privateGhEnv('/d/secrets/gh', {
      PATH: '/usr/bin',
      GH_TOKEN: 't',
      GITHUB_TOKEN: 't',
      GH_ENTERPRISE_TOKEN: 't',
      GITHUB_ENTERPRISE_TOKEN: 't',
      GH_HOST: 'x',
      GH_CONFIG_DIR: '/home/u/.config/gh',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    });
    expect(env).toEqual({
      PATH: '/usr/bin',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null',
      GH_CONFIG_DIR: '/d/secrets/gh',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      NO_COLOR: '1',
    });
  });

  it('logs in with the token kept in its own config, off the shared keyring, and signs out by its own file only', () => {
    expect(ghLoginArgs('github.com')).toContain('--insecure-storage');
    expect(ghLoginArgs('github.com')).not.toContain('setup-git');
    const removed: string[] = [];
    privateGhSignOut('/d/secrets/gh', (f) => removed.push(f));
    expect(removed).toEqual(['/d/secrets/gh/hosts.yml']);
    expect(privateCredentialHelper(privateGhPaths("/d/it's"))).toBe(
      `!GH_CONFIG_DIR='/d/it'\\''s/secrets/gh' GH_TOKEN= GITHUB_TOKEN= DBUS_SESSION_BUS_ADDRESS='unix:path=/dev/null' '/d/it'\\''s/tools/gh/2.107.0/bin/gh' auth git-credential`,
    );
  });

  it('installs nothing for a platform whose digest is not pinned (fail closed)', () => {
    const pin = {
      version: '9.9.9',
      files: {
        'linux-x64': { file: 'gh_9.9.9_linux_amd64.tar.gz', sha256: 'a'.repeat(64) },
        'linux-arm64': { file: 'gh_9.9.9_linux_arm64.tar.gz', sha256: '' },
        'darwin-x64': { file: 'gh_9.9.9_macOS_amd64.zip', sha256: 'b'.repeat(64) },
        'darwin-arm64': { file: 'gh_9.9.9_macOS_arm64.zip', sha256: '' },
      },
    };
    expect(ghPlan('linux', 'arm64', pin)).toBeNull();
    expect(ghPlan('win32', 'x64', pin)).toBeNull();
    const plan = ghPlan('linux', 'x64', pin);
    expect(plan?.archives[0]).toMatchObject({
      url: 'https://github.com/cli/cli/releases/download/v9.9.9/gh_9.9.9_linux_amd64.tar.gz',
      checksum: { algo: 'sha256', hex: 'a'.repeat(64) },
      format: 'tar',
      strip: true,
      tool: 'gh',
    });
    expect(plan?.archives[0]?.bins).toBeUndefined();
    expect(ghPlan('darwin', 'x64', pin)?.archives[0]?.format).toBe('zip');
  });

  it('gives the doctor line for each state', () => {
    expect(privateGhDoctorLine({ mode: 'private', installed: true, signedIn: true, login: 'sam' })).toEqual({
      ok: true,
      text: 'GitHub · sam',
    });
    expect(privateGhDoctorLine({ mode: 'private', installed: false, signedIn: false }).text).toContain(
      'not installed',
    );
    expect(privateGhDoctorLine({ mode: 'private', installed: true, signedIn: false }).text).toBe(
      'GitHub: not signed in',
    );
    expect(
      privateGhDoctorLine({ mode: 'private', installed: true, signedIn: false, expired: true }).text,
    ).toBe('GitHub: sign-in expired');
    expect(privateGhDoctorLine({ mode: 'legacy', installed: true, signedIn: true }).ok).toBe(true);
  });
});

describe('device sign-in failures', () => {
  it('reads the reason from gh output', () => {
    expect(ghFailReason('error: access_denied')).toBe('denied');
    expect(ghFailReason('failed to authenticate: expired_token')).toBe('expired');
    expect(ghFailReason('dial tcp: lookup github.com: no such host')).toBe('network');
    expect(ghFailReason('! First copy your one-time code: ABCD-1234')).toBeNull();
  });

  it('turns a failure into the screen words, and still reads the code', () => {
    const parse = parseGhDeviceWithFailures('github.com', "Sam's PC");
    expect(parse({ text: 'error: expired_token', raw: 'error: expired_token' } as never)).toEqual({
      failed: ghFailWords('expired', "Sam's PC"),
    });
    const raw =
      '! First copy your one-time code: ABCD-1234\nOpen this URL to continue in your web browser: https://github.com/login/device\n';
    expect(parse({ text: raw, raw } as never)).toMatchObject({ prompt: { userCode: 'ABCD-1234' } });
    expect(ghFailWords('gh_missing', "Sam's PC")).toBe(
      "GitHub's sign-in tool is not on Sam's PC yet. Guildwise installs it for you. If this keeps failing, the download was blocked.",
    );
  });
});

describe('entry points refuse before any network call (clone, push, create × each limit)', () => {
  const OUTSIDE: Record<LimitMode, string | null> = {
    created: 'https://github.com/acme/secret.git',
    chosen: 'https://github.com/acme/secret.git',
    // limit all: every repository on the host is inside; the only refusal left is after disconnect
    all: null,
  };

  it('"Create new" with a bare name takes the default owner; a repository Guildwise created is probed and cloned', async () => {
    bind('created');
    const root = mkdtempSync(join(tmpdir(), 'limit-create-'));
    const calls: string[] = [];
    const exec: Executor = {
      run: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`);
        return { exitCode: 128, stdout: '', stderr: 'remote: Repository not found.' } as ExecResult;
      },
    };
    const creator = { run: vi.fn(async () => ({ ok: true })) };
    const cloner = new RepoCloner({
      repoRoots: () => [root],
      exec,
      findExisting: async () => undefined,
      creator,
    });
    const base = {
      repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d2',
      projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d3',
      projectKey: 'TOY',
      projectName: 'Toy',
    };
    const bare = await cloner.run({
      ...base,
      requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d1',
      name: 'new-one',
      remoteUrl: 'https://github.com/sam/new-one.git',
      create: { name: 'new-one', visibility: 'private' },
    });
    expect(bare).toMatchObject({ ok: true, state: 'created' });
    expect(calls).toEqual([]);
    // a retry for a repository already on the created list goes through the probe as before
    const again = await cloner.run({
      ...base,
      requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789d4',
      name: 'made-here',
      remoteUrl: 'https://github.com/sam/made-here.git',
      create: { name: 'sam/made-here', visibility: 'private' },
    });
    expect(again).toMatchObject({ ok: true, state: 'created' });
    expect(calls.some((c) => c.includes('ls-remote -- https://github.com/sam/made-here.git'))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  for (const mode of ['created', 'chosen', 'all'] as const) {
    it(`limit ${mode}: RepoCloner.clone refuses a repository outside it with no process`, async () => {
      if (OUTSIDE[mode]) bind(mode);
      else bind(mode, { connected: false });
      const exec = new NoSpawn();
      const cloner = new RepoCloner({
        repoRoots: () => ['/nonexistent-root'],
        exec,
        findExisting: async () => undefined,
        creator: { run: async () => ({ ok: false, error: 'must not create' }) },
      });
      const r = await cloner.run({
        requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a2',
        projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a3',
        projectKey: 'TOY',
        projectName: 'Toy',
        name: 'secret',
        remoteUrl: OUTSIDE[mode] ?? 'https://github.com/sam/made-here.git',
      });
      expect(r).toMatchObject({ ok: false, state: 'failed' });
      expect(r.error).toContain(
        OUTSIDE[mode]
          ? `acme/secret is outside where the team may work on GitHub: ${LIMIT_LABELS[mode]}`
          : "GitHub is not connected on Sam's PC",
      );
      expect(exec.calls).toEqual([]);
    });

    it(`limit ${mode}: RepoCloner "Create new" under the default owner reaches the creator`, async () => {
      bind(mode);
      const root = mkdtempSync(join(tmpdir(), 'limit-create-'));
      // the repository does not exist yet: a probe (only where the clone limit already allows it) finds nothing
      const calls: string[] = [];
      const exec: Executor = {
        run: async (cmd, args) => {
          calls.push(`${cmd} ${args.join(' ')}`);
          return { exitCode: 128, stdout: '', stderr: 'remote: Repository not found.' } as ExecResult;
        },
      };
      const creator = { run: vi.fn(async () => ({ ok: true, localPath: join(root, 'new-one') })) };
      const cloner = new RepoCloner({
        repoRoots: () => [root],
        exec,
        findExisting: async () => undefined,
        creator,
      });
      const r = await cloner.run({
        requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b1',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b2',
        projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789b3',
        projectKey: 'TOY',
        projectName: 'Toy',
        name: 'new-one',
        remoteUrl: 'https://github.com/sam/new-one.git',
        create: { name: 'sam/new-one', visibility: 'private' },
      });
      expect(r).toMatchObject({ ok: true, state: 'created' });
      expect(creator.run).toHaveBeenCalledWith(expect.objectContaining({ name: 'sam/new-one' }));
      // not on the created list yet: under created and chosen the repository is not probed before it is made
      if (mode !== 'all') expect(calls).toEqual([]);
      rmSync(root, { recursive: true, force: true });
    });

    it(`limit ${mode}: RepoCloner "Create new" for an owner outside it is refused with no process`, async () => {
      bind(mode, mode === 'all' ? { owners: ['sam'] } : {});
      const root = mkdtempSync(join(tmpdir(), 'limit-create-'));
      const exec = new NoSpawn();
      const creator = { run: vi.fn(async () => ({ ok: false, error: 'must not create' })) };
      const cloner = new RepoCloner({
        repoRoots: () => [root],
        exec,
        findExisting: async () => undefined,
        creator,
      });
      const r = await cloner.run({
        requestId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c1',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c2',
        projectId: '019e3f6a-7b1c-7a2d-8c3e-0123456789c3',
        projectKey: 'TOY',
        projectName: 'Toy',
        name: 'made-outside',
        remoteUrl: 'https://github.com/someone-else/made-outside.git',
        create: { name: 'someone-else/made-outside', visibility: 'private' },
      });
      expect(r).toMatchObject({ ok: false, state: 'failed' });
      expect(r.error).toContain(
        `someone-else/made-outside cannot be created: someone-else is outside where the team may work on GitHub: ${LIMIT_LABELS[mode]}`,
      );
      expect(creator.run).not.toHaveBeenCalled();
      expect(exec.calls).toEqual([]);
      rmSync(root, { recursive: true, force: true });
    });

    it(`limit ${mode}: pushFrom refuses before git push runs`, async () => {
      if (OUTSIDE[mode]) bind(mode);
      else bind(mode, { connected: false });
      const dir = mkdtempSync(join(tmpdir(), 'limit-push-'));
      execFileSync('git', ['init', '-q', '--bare', dir]);
      execFileSync('git', [
        '-C',
        dir,
        'remote',
        'add',
        'origin',
        OUTSIDE[mode] ?? 'https://github.com/sam/made-here.git',
      ]);
      const auth = vi.fn(async () => ({ args: [], env: {} }));
      const r = await pushFrom({ path: dir, clone: dir }, 'a'.repeat(40), 'refs/heads/main', { auth });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain(
        OUTSIDE[mode] ? 'acme/secret is outside where the team may work' : 'not connected',
      );
      expect(auth).not.toHaveBeenCalled();
      rmSync(dir, { recursive: true, force: true });
    });
  }
});
