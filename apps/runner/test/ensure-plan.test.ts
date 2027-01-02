import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { EnvEnsurePayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  CHANGED_SINCE_APPROVAL,
  type EnsureDeps,
  ensureEnvironment,
  planEnvironment,
} from '../src/toolchain/ensure.ts';
import type { ExecResult, Executor } from '../src/toolchain/exec.ts';
import { PLAYWRIGHT_CHROMIUM } from '../src/toolchain/pins.ts';
import type { STACKS } from '../src/toolchain/stacks.ts';
import type { ToolSpec } from '../src/toolchain/types.ts';
import type { UserInstaller, UserInstallPlan, UserInstallResolver } from '../src/toolchain/user-install.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const PROJECT = '0190aaaa-0000-7000-8000-000000000001';
const REPO = '0190aaaa-0000-7000-8000-0000000000a1';
const REMOTE = 'github.com/acme/app';

const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '' });
const fail = (): ExecResult => ({ exitCode: 127, stdout: '', stderr: 'not found' });

class Machine implements Executor {
  calls: string[] = [];
  present = new Set<string>();
  async run(cmd: string, args: string[]): Promise<ExecResult> {
    const line = [cmd, ...args].join(' ');
    this.calls.push(line);
    if (line === 'fake --version') return this.present.has('fake') ? ok('fake 2.0.0') : fail();
    if (line === 'nock --version') return this.present.has('nock') ? ok('nock 1.0.0') : fail();
    if (line === 'install-nock') {
      this.present.add('nock');
      return ok();
    }
    if (line.startsWith('pnpm install')) return ok();
    return fail();
  }
}

/** A resolver-backed installer: `version` decides what the resolver returns now. */
class Installer implements UserInstaller {
  installed: UserInstallPlan[] = [];
  constructor(
    private readonly m: Machine,
    public version = '2.0.0',
  ) {}
  async resolve(resolver: UserInstallResolver): Promise<UserInstallPlan | null> {
    return resolver({
      params: {},
      platform: 'linux',
      arch: 'x64',
      root: '/r',
      fetchText: async () => this.version,
    });
  }
  async install(_id: string, resolver: UserInstallResolver) {
    const plan = await this.resolve(resolver);
    if (!plan) return null;
    this.installed.push(plan);
    this.m.present.add('fake');
    return { ok: true as const, detail: 'installed' };
  }
}

const fakeResolver: UserInstallResolver = async (ctx) => {
  const v = await ctx.fetchText('meta');
  return {
    archives: [
      {
        url: `https://example.com/fake-${v}.tar.xz`,
        checksum: { algo: 'sha256', hex: v === '2.0.0' ? 'a'.repeat(64) : 'b'.repeat(64) },
        format: 'tar',
        tool: 'fake',
        version: v,
      },
    ],
  };
};

const TOOLS: Record<string, ToolSpec> = {
  fake: {
    id: 'fake',
    name: 'Fake',
    checks: () => [{ cmd: 'fake', args: ['--version'], version: /(\d+\.\d+\.\d+)/ }],
    recipes: () => ({}),
    userInstall: fakeResolver,
  },
  nock: {
    id: 'nock',
    name: 'Nock',
    checks: () => [{ cmd: 'nock', args: ['--version'] }],
    recipes: () => ({ any: [{ cmd: 'install-nock', args: [] }] }),
  },
  sys: {
    id: 'sys',
    name: 'Sys',
    checks: () => [{ cmd: 'sys', args: ['--version'] }],
    recipes: () => ({ apt: [{ cmd: 'apt-get', args: ['install', 'sys'] }] }),
  },
};

const tables = (tools: string[]) => ({
  stacks: [
    {
      id: 'node',
      name: 'Node.js',
      detect: () => null,
      tools: () => tools,
      deps: () => [{ name: 'pnpm install', cmd: 'pnpm', args: ['install', '--frozen-lockfile'] }],
    },
  ] as unknown as typeof STACKS,
  tools: TOOLS,
});

function repo(lock = 'lock: 1\n'): string {
  const root = tmp('aom-plan-');
  for (const [rel, text] of Object.entries({
    'package.json': '{"name":"app"}',
    'pnpm-lock.yaml': lock,
  })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const payload = (): EnvEnsurePayload =>
  ({
    projectId: PROJECT,
    repos: [{ repoId: REPO, name: 'app', remoteUrlNormalized: REMOTE, projectPath: '' }],
    access: { allowInstall: true, allowDocker: false, allowedPaths: [] },
  }) as unknown as EnvEnsurePayload;

function deps(
  dir: string,
  m: Machine,
  inst: Installer,
  tools: string[],
  extra: Partial<EnsureDeps> = {},
): EnsureDeps {
  return {
    exec: m,
    platform: 'linux',
    userInstaller: inst,
    toolchainsRoot: tmp('aom-tc-'),
    findRepo: async () => ({ localPath: dir }),
    tables: tables(tools),
    installScriptsAllowed: () => true,
    ...extra,
  };
}

describe('planEnvironment', () => {
  it('lists the exact tool download, the dependency step with its lockfile hash, and the clone', async () => {
    const dir = repo();
    const m = new Machine();
    const plan = await planEnvironment(payload(), deps(dir, m, new Installer(m), ['fake', 'sys']));
    const tool = plan.actions.find((a) => a.kind === 'tool.install');
    expect(tool?.fields).toMatchObject({
      tool: 'fake',
      version: '2.0.0',
      url: 'https://example.com/fake-2.0.0.tar.xz',
      checksum: `sha256:${'a'.repeat(64)}`,
    });
    expect(tool?.label).toBe('install Fake 2.0.0 (checksum-verified download)');
    const dep = plan.actions.find((a) => a.kind === 'deps.install');
    expect(dep?.fields.repo).toBe(REMOTE);
    expect(dep?.fields.command).toBe('pnpm install --frozen-lockfile');
    expect(dep?.fields.lockfile).toMatch(/^pnpm-lock\.yaml sha256:[0-9a-f]{64}$/);
    expect(plan.ranWithout.some((l) => l.startsWith('app cloned at'))).toBe(true);
    expect(plan.problems.some((p) => p.startsWith('Sys:'))).toBe(true);
    // nothing was installed while planning
    expect(m.present.size).toBe(0);
  });

  it('puts a ready tool in ranWithout and a recipe tool as a no-checksum action', async () => {
    const m = new Machine();
    m.present.add('fake');
    const plan = await planEnvironment(payload(), deps(repo(), m, new Installer(m), ['fake', 'nock']));
    expect(plan.ranWithout).toContain('Fake 2.0.0: ready');
    const nock = plan.actions.find((a) => a.fields.tool === 'nock');
    expect(nock?.label).toBe('install Nock with: install-nock (no checksum)');
  });
});

describe('approvedActions at run time', () => {
  it('installs exactly the approved actions', async () => {
    const dir = repo();
    const m = new Machine();
    const inst = new Installer(m);
    const plan = await planEnvironment(payload(), deps(dir, m, inst, ['fake']));
    const approved = new Set(plan.actions.map((a) => a.hash));
    const r = await ensureEnvironment(payload(), deps(dir, m, inst, ['fake'], { approvedActions: approved }));
    expect(r.state).toBe('ready');
    expect(inst.installed).toHaveLength(1);
    expect(m.calls).toContain('pnpm install --frozen-lockfile');
  });

  it('refuses a tool whose resolved version or checksum changed after the yes', async () => {
    const dir = repo();
    const m = new Machine();
    const inst = new Installer(m);
    const plan = await planEnvironment(payload(), deps(dir, m, inst, ['fake']));
    inst.version = '2.0.1';
    const r = await ensureEnvironment(
      payload(),
      deps(dir, m, inst, ['fake'], { approvedActions: new Set(plan.actions.map((a) => a.hash)) }),
    );
    expect(inst.installed).toHaveLength(0);
    expect(r.tools.find((t) => t.tool === 'Fake')).toMatchObject({
      status: 'needs_access',
      detail: CHANGED_SINCE_APPROVAL,
    });
    expect(r.state).toBe('needs_access');
  });

  it('defers a dependency step whose lockfile changed after the yes', async () => {
    const dir = repo();
    const m = new Machine();
    m.present.add('fake');
    const inst = new Installer(m);
    const plan = await planEnvironment(payload(), deps(dir, m, inst, ['fake']));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), 'lock: 2\n');
    const r = await ensureEnvironment(
      payload(),
      deps(dir, m, inst, ['fake'], { approvedActions: new Set(plan.actions.map((a) => a.hash)) }),
    );
    expect(m.calls).not.toContain('pnpm install --frozen-lockfile');
    expect(r.tools.find((t) => t.tool === 'pnpm install')?.detail).toBe(CHANGED_SINCE_APPROVAL);
  });

  it('refuses a recipe tool that was not approved', async () => {
    const m = new Machine();
    const r = await ensureEnvironment(
      payload(),
      deps(repo(), m, new Installer(m), ['nock'], { approvedActions: new Set() }),
    );
    expect(m.calls).not.toContain('install-nock');
    expect(r.tools.find((t) => t.tool === 'Nock')?.detail).toBe(CHANGED_SINCE_APPROVAL);
  });

  it('Strict run with nothing approved: a checksum-verified download that was not planned is refused', async () => {
    const m = new Machine();
    const inst = new Installer(m);
    const r = await ensureEnvironment(
      payload(),
      deps(repo(), m, inst, ['fake'], { approvedActions: new Set(), toolDownloadsOk: false }),
    );
    expect(inst.installed).toHaveLength(0);
    expect(m.calls).not.toContain('pnpm install --frozen-lockfile');
    expect(r.tools.find((t) => t.tool === 'Fake')?.detail).toBe(CHANGED_SINCE_APPROVAL);
  });

  it('runs checksum-verified downloads without the set when the profile allows them, never a dependency step', async () => {
    const m = new Machine();
    const inst = new Installer(m);
    const r = await ensureEnvironment(
      payload(),
      deps(repo(), m, inst, ['fake'], { approvedActions: new Set(), toolDownloadsOk: true }),
    );
    expect(inst.installed).toHaveLength(1);
    expect(m.calls).not.toContain('pnpm install --frozen-lockfile');
    expect(r.tools.find((t) => t.tool === 'pnpm install')?.detail).toBe(CHANGED_SINCE_APPROVAL);
  });

  it('runs the dependency step of a repository accepted at setup without the set, no other one', async () => {
    const m = new Machine();
    m.present.add('fake');
    const inst = new Installer(m);
    const accepted = await ensureEnvironment(
      payload(),
      deps(repo(), m, inst, ['fake'], { approvedActions: new Set(), depsAllowed: (r) => r === REMOTE }),
    );
    expect(m.calls).toContain('pnpm install --frozen-lockfile');
    expect(accepted.tools.find((t) => t.tool === 'pnpm install')?.detail).not.toBe(CHANGED_SINCE_APPROVAL);
    const m2 = new Machine();
    m2.present.add('fake');
    const other = await ensureEnvironment(
      payload(),
      deps(repo(), m2, new Installer(m2), ['fake'], {
        approvedActions: new Set(),
        depsAllowed: (r) => r === 'example.com/other',
      }),
    );
    expect(m2.calls).not.toContain('pnpm install --frozen-lockfile');
    expect(other.tools.find((t) => t.tool === 'pnpm install')?.detail).toBe(CHANGED_SINCE_APPROVAL);
  });
});

describe('planEnvironment: Playwright Chromium for an E2E suite without a lockfile', () => {
  /** Runs `fn` with linux-x64 either unpinned or pinned to a stub, then restores the shipped table. */
  async function withLinuxX64<T>(pinned: boolean, fn: () => Promise<T>): Promise<T> {
    const files = PLAYWRIGHT_CHROMIUM.builds['1254']?.files as Record<string, unknown>;
    const saved = files['linux-x64'];
    if (pinned)
      files['linux-x64'] = {
        path: 'linux64/chrome-headless-shell-linux64.zip',
        dir: 'chrome-headless-shell-linux64',
        sha256: 'ab'.repeat(32),
      };
    else delete files['linux-x64'];
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete files['linux-x64'];
      else files['linux-x64'] = saved;
    }
  }
  const e2eRepo = (): string => {
    const root = tmp('aom-plan-e2e-');
    writeFileSync(join(root, 'package.json'), '{"name":"app"}');
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'e2e', 'playwright.config.ts'), '');
    return root;
  };
  const planFor = (dir: string) => {
    const m = new Machine();
    return planEnvironment(payload(), {
      exec: m,
      platform: 'linux',
      userInstaller: new Installer(m),
      toolchainsRoot: tmp('aom-tc-'),
      findRepo: async () => ({ localPath: dir }),
      installScriptsAllowed: () => true,
    });
  };

  it('on an unpinned platform it is not a problem and not an action', async () => {
    await withLinuxX64(false, async () => {
      const plan = await planFor(e2eRepo());
      expect(plan.problems.filter((p) => /Playwright/.test(p))).toEqual([]);
      expect(plan.actions.some((a) => /laywright/.test(String(a.fields.tool)))).toBe(false);
    });
  });

  it('on a pinned platform the missing lockfile is still a problem', async () => {
    await withLinuxX64(true, async () => {
      const plan = await planFor(e2eRepo());
      expect(plan.problems.some((p) => /Playwright.*no pinned Playwright version/.test(p))).toBe(true);
    });
  });
});
