import type { EnvEnsurePayload } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { envPlanHold } from '../src/policy/env-plan.ts';
import { commandHashOf, gateEnvEnsure, heldEnvEnsure, outsidePaths } from '../src/policy/gate.ts';
import { actionHash, type HeldAction } from '../src/policy/held.ts';
import { DEFAULT_POLICY, type Policy, PolicySchema } from '../src/policy/schema.ts';
import { depsAllowedFor, toolDownloadsAllowed } from '../src/policy/trust-profile.ts';

const ORG = '0190a000-0000-7000-8000-000000000001';
const AGENT = '0190a000-0000-7000-8000-000000000002';
const CODE = '/home/u/code';
const set = (p: Partial<Policy>): Policy =>
  PolicySchema.parse({
    ...DEFAULT_POLICY,
    setupDone: true,
    devops: { agents: { [ORG]: AGENT } },
    ceiling: { ...DEFAULT_POLICY.ceiling, mountRoots: [CODE] },
    ...p,
  });
const STRICT = set({});
const STRICT_TICK = set({ toolInstall: true });
const STANDARD = set({ trustProfile: 'standard' });
const ctx = {
  codeRoots: [CODE],
  folderOk: (p: string, roots: readonly string[]) => roots.some((r) => p.startsWith(`${r}/`)),
};

const env = (a: object = {}) =>
  ({
    requestId: '0190a000-0000-7000-8000-000000000010',
    projectId: '0190a000-0000-7000-8000-000000000011',
    repos: [
      { repoId: '0190a000-0000-7000-8000-000000000012', name: 'GuildwiseHQ', remoteUrlNormalized: 'x/r' },
    ],
    access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false, ...a },
  }) as unknown as EnvEnsurePayload;

const act = (kind: HeldAction['kind'], label: string, fields: Record<string, string>): HeldAction => ({
  kind,
  label,
  fields,
  hash: actionHash(kind, fields),
});
const NODE = act('tool.install', 'install Node.js 22.23.5 (checksum-verified download)', {
  tool: 'node',
  name: 'Node.js',
  version: '22.23.5',
  url: 'https://nodejs.org/dist/v22.23.5/node.tar.xz',
  checksum: `sha256:${'a'.repeat(64)}`,
  steps: '',
});
const PNPM = act('tool.install', 'install pnpm 12.8.1 (checksum-verified download)', {
  tool: 'pnpm',
  name: 'pnpm',
  version: '12.8.1',
  url: 'https://example.com/pnpm',
  checksum: `sha256:${'b'.repeat(64)}`,
  steps: '',
});
const RECIPE = act('tool.install', 'install Foo with: foo-install (no checksum)', {
  tool: 'foo',
  name: 'Foo',
  version: '{}',
  commands: 'foo-install',
});
const DEPS = act('deps.install', 'install dependencies of GuildwiseHQ (pnpm install --frozen-lockfile)', {
  repo: 'x/r',
  dir: '.',
  command: 'pnpm install --frozen-lockfile',
  lockfile: `pnpm-lock.yaml sha256:${'c'.repeat(64)}`,
  scripts: 'script-free',
});
const PLAN = {
  actions: [NODE, PNPM, RECIPE, DEPS],
  ranWithout: ['GuildwiseHQ cloned at ~/code/guildwise-hq'],
  problems: [],
};

const hold = (d: ReturnType<typeof gateEnvEnsure>) => {
  if (d.action !== 'hold') throw new Error(`expected a hold, got ${d.action}`);
  return d;
};

describe('the hold of a planned environment preparation', () => {
  it('Strict: one item with a one-line summary and every action, commandHash as in 1.10.x', () => {
    const p = env({ allowedPaths: ['/opt/foo'] });
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    const h = envPlanHold(base, p, PLAN, {
      standard: false,
      toolDownloadsOk: toolDownloadsAllowed(STRICT),
      paths: [{ path: '/opt/foo', line: 'write to /opt/foo' }],
    });
    expect(h.actions.map((a) => a.kind)).toEqual([
      'tool.install',
      'tool.install',
      'tool.install',
      'deps.install',
      'path.write',
    ]);
    expect(h.decision.summary).toBe(
      'Set up GuildwiseHQ: install Node.js 22.23.5 and pnpm 12.8.1 and Foo {}, install dependencies (1 repository), write to 1 folder; runs without your yes: 1 step',
    );
    expect(h.decision.summary).not.toContain('\n');
    expect(h.decision.detail).toContain('url       https://nodejs.org/dist/v22.23.5/node.tar.xz');
    expect(h.decision.detail).toContain(`checksum  sha256:${'a'.repeat(64)}`);
    expect(h.decision.commandHash).toBe(commandHashOf('env.ensure', { ...p, requestId: undefined }));
    expect(h.decision.commandHash).toBe(base.commandHash);
    // Strict labels stay plain
    expect(h.actions.some((a) => a.label.includes('Standard'))).toBe(false);
  });

  it('Strict with the download tick: checksum downloads run on the yes without being in the set', () => {
    const p = env({ allowedPaths: ['/opt/foo'] });
    const h = envPlanHold(hold(gateEnvEnsure(STRICT_TICK, p, ctx)), p, PLAN, {
      standard: false,
      toolDownloadsOk: toolDownloadsAllowed(STRICT_TICK),
      paths: [{ path: '/opt/foo', line: 'write to /opt/foo' }],
    });
    expect(h.actions.map((a) => a.fields.tool ?? a.kind)).toEqual(['foo', 'deps.install', 'path.write']);
    expect(h.ranWithout).toContain(`${NODE.label} (allowed by the download tick)`);
  });

  it('Standard with a folder outside the code folder: the group shows only what is beyond the profile', () => {
    const p = env({ allowedPaths: [`${CODE}/ok`, '/opt/foo'] });
    const base = hold(gateEnvEnsure(STANDARD, p, ctx));
    const outside = outsidePaths(STANDARD, p, ctx.codeRoots);
    expect(outside.map((o) => o.path)).toEqual(['/opt/foo']);
    const h = envPlanHold(base, p, PLAN, {
      standard: true,
      toolDownloadsOk: toolDownloadsAllowed(STANDARD),
      paths: outside,
      ranFirst: true,
    });
    // no checksum-verified tool in the held actions; deps are always held; only the outside folder
    expect(h.actions.map((a) => a.kind)).toEqual(['tool.install', 'deps.install', 'path.write']);
    expect(h.actions[0]?.fields.tool).toBe('foo');
    expect(h.actions[0]?.label).toContain('not part of the Standard profile');
    expect(h.actions[1]?.label).toContain('a dependency install: not part of the Standard profile');
    expect(h.actions[2]).toMatchObject({ fields: { path: '/opt/foo' } });
    expect(h.actions[2]?.label).toContain('outside the runner code folder');
    expect(h.ranWithout).toContain(`${NODE.label}, already ran (inside the Standard profile)`);
    expect(h.ranWithout).toContain(`${PNPM.label}, already ran (inside the Standard profile)`);
    // labels are not hashed: the action a yes covers is the same exact step
    expect(h.actions[1]?.hash).toBe(DEPS.hash);
    expect(h.decision.commandHash).toBe(base.commandHash);
  });

  it('Standard: the dependency install of a repository accepted at setup is not in the group', () => {
    const accepted = set({ trustProfile: 'standard', dependencyInstallRepos: { 'x/r': true } });
    const p = env({ allowedPaths: ['/opt/foo'] });
    const depsRepos = depsAllowedFor(accepted, p.repos);
    expect(depsRepos).toEqual(['x/r']);
    const h = envPlanHold(hold(gateEnvEnsure(accepted, p, ctx)), p, PLAN, {
      standard: true,
      toolDownloadsOk: toolDownloadsAllowed(accepted),
      paths: outsidePaths(accepted, p, ctx.codeRoots),
      depsAllowed: (r) => depsRepos.includes(r),
    });
    expect(h.actions.map((a) => a.kind)).toEqual(['tool.install', 'path.write']);
    expect(h.ranWithout).toContain(
      `${DEPS.label} (inside the Standard profile: this repository was accepted at setup)`,
    );
    // another repository's step is still held
    const other = act('deps.install', 'install dependencies of Other (pnpm install)', {
      ...DEPS.fields,
      repo: 'x/o',
    });
    const h2 = envPlanHold(
      hold(gateEnvEnsure(accepted, p, ctx)),
      p,
      { ...PLAN, actions: [other] },
      {
        standard: true,
        toolDownloadsOk: true,
        paths: [],
        depsAllowed: (r) => depsRepos.includes(r),
      },
    );
    expect(h2.actions.map((a) => a.fields.repo)).toEqual(['x/o']);
  });

  it('Strict ignores an accepted repository: its dependency install stays in the group', () => {
    const p = env({ allowedPaths: ['/opt/foo'] });
    const h = envPlanHold(hold(gateEnvEnsure(STRICT, p, ctx)), p, PLAN, {
      standard: false,
      toolDownloadsOk: false,
      paths: [],
      depsAllowed: () => true,
    });
    expect(h.actions.some((a) => a.kind === 'deps.install')).toBe(true);
  });

  it('Standard without outside folders lists no folder; the gate still refuses over the ceiling', () => {
    expect(outsidePaths(STANDARD, env({ allowedPaths: [`${CODE}/ok`] }), ctx.codeRoots)).toEqual([]);
    expect(outsidePaths(STRICT, env({ allowedPaths: ['/opt/foo'] }), ctx.codeRoots)).toEqual([]);
    const noCeiling = set({
      trustProfile: 'standard',
      ceiling: { ...DEFAULT_POLICY.ceiling, mountRoots: [] },
    });
    expect(gateEnvEnsure(noCeiling, env({ allowedPaths: [`${CODE}/x`] }), ctx).action).toBe('refuse');
  });

  it('a plan that could not be made holds no actions and says so', () => {
    const p = env();
    const base = hold(heldEnvEnsure(STRICT, p, []));
    const h = envPlanHold(base, p, null, {
      standard: false,
      toolDownloadsOk: false,
      paths: [],
      planError: 'no network',
      setupPending: false,
    });
    expect(h.actions).toEqual([]);
    expect(h.decision.detail).toContain('the plan could not be made (no network)');
    expect(h.decision.detail).toContain('nothing to install');
    // held as before: a planning error never runs without a yes
    expect(h.nothingToApprove).toBe(false);
  });

  it('a changed version, path or repository is another action (another hash)', () => {
    const other = act('tool.install', NODE.label, { ...NODE.fields, version: '22.23.6' });
    expect(other.hash).not.toBe(NODE.hash);
    expect(actionHash('path.write', { path: '/opt/bar' })).not.toBe(
      actionHash('path.write', { path: '/opt/foo' }),
    );
    expect(actionHash('deps.install', { ...DEPS.fields, repo: 'x/other' })).not.toBe(DEPS.hash);
  });
});

describe('the hold with the tool manager deciding tool installs', () => {
  it('Strict: tool installs are left out, dependency installs and paths are held as before, commandHash unchanged', () => {
    const p = env({ allowedPaths: ['/opt/foo'] });
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    const h = envPlanHold(base, p, PLAN, {
      standard: false,
      toolDownloadsOk: toolDownloadsAllowed(STRICT),
      paths: [{ path: '/opt/foo', line: 'write to /opt/foo' }],
      toolsByManager: true,
    });
    expect(h.actions.map((a) => a.kind)).toEqual(['deps.install', 'path.write']);
    expect(h.ranWithout.filter((l) => l.includes('tool manager'))).toHaveLength(3);
    expect(h.decision.commandHash).toBe(base.commandHash);
  });

  it('only dependency steps still hold exactly as without the manager', () => {
    const p = env();
    const only = { actions: [DEPS], ranWithout: [], problems: [] };
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    const a = envPlanHold(base, p, only, { standard: false, toolDownloadsOk: false, paths: [] });
    const b = envPlanHold(base, p, only, {
      standard: false,
      toolDownloadsOk: false,
      paths: [],
      toolsByManager: true,
    });
    expect(b.actions).toEqual(a.actions);
  });
});

describe('a plan with nothing to approve runs without a hold', () => {
  const EMPTY = { actions: [], ranWithout: ['GuildwiseHQ cloned at ~/code/guildwise-hq'], problems: [] };
  const strictOpts = { standard: false, toolDownloadsOk: toolDownloadsAllowed(STRICT), paths: [] };

  // This replaces the old way: an empty plan was held and waited for a yes that approved nothing (the bug).
  it('Strict with the install right: an empty plan made without an error is not held', () => {
    const p = env();
    expect(p.access.allowInstall).toBe(true);
    const h = envPlanHold(hold(gateEnvEnsure(STRICT, p, ctx)), p, EMPTY, {
      ...strictOpts,
      setupPending: false,
    });
    expect(h.nothingToApprove).toBe(true);
    expect(h.actions).toEqual([]);
    // the run may do only this
    expect(h.ranWithout).toEqual(['GuildwiseHQ cloned at ~/code/guildwise-hq']);
  });

  it('a problem a yes cannot fix does not keep the hold', () => {
    const p = env();
    const h = envPlanHold(
      hold(gateEnvEnsure(STRICT, p, ctx)),
      p,
      { ...EMPTY, problems: ['the Docker daemon is not running'] },
      { ...strictOpts, setupPending: false },
    );
    expect(h.nothingToApprove).toBe(true);
  });

  it('one tool without a checksum is held, the yes covers exactly that install', () => {
    const p = env();
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    const h = envPlanHold(base, p, { ...EMPTY, actions: [RECIPE] }, { ...strictOpts, setupPending: false });
    expect(h.nothingToApprove).toBe(false);
    expect(h.actions).toEqual([RECIPE]);
    expect(h.decision.summary).toBe('Set up GuildwiseHQ: install Foo {}; runs without your yes: 1 step');
    expect(h.decision.commandHash).toBe(base.commandHash);
  });

  it('one dependency install is held, the yes covers exactly that install', () => {
    const p = env();
    const h = envPlanHold(
      hold(gateEnvEnsure(STRICT, p, ctx)),
      p,
      { ...EMPTY, actions: [DEPS] },
      { ...strictOpts, setupPending: false },
    );
    expect(h.nothingToApprove).toBe(false);
    expect(h.actions).toEqual([DEPS]);
    expect(h.actions[0]?.hash).toBe(DEPS.hash);
  });

  it('the held actions and text of an empty plan are the same whether it is held or not', () => {
    const p = env();
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    const quiet = envPlanHold(base, p, EMPTY, { ...strictOpts, setupPending: false });
    const pending = envPlanHold(base, p, EMPTY, { ...strictOpts, setupPending: true });
    expect(quiet.decision).toEqual(pending.decision);
    expect(quiet.decision.detail).toContain('nothing to install: a yes runs the check only');
  });

  it('setup pending (or not said) keeps the hold for an empty plan', () => {
    const p = env();
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    expect(envPlanHold(base, p, EMPTY, { ...strictOpts, setupPending: true }).nothingToApprove).toBe(false);
    expect(envPlanHold(base, p, EMPTY, strictOpts).nothingToApprove).toBe(false);
  });

  it('a planning error keeps the hold, also when it comes with an empty plan', () => {
    const p = env();
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    expect(
      envPlanHold(base, p, null, { ...strictOpts, setupPending: false, planError: 'tool box down' })
        .nothingToApprove,
    ).toBe(false);
    expect(
      envPlanHold(base, p, EMPTY, { ...strictOpts, setupPending: false, planError: 'tool box down' })
        .nothingToApprove,
    ).toBe(false);
    expect(envPlanHold(base, p, null, { ...strictOpts, setupPending: false }).nothingToApprove).toBe(false);
  });

  it('an empty plan with a folder to write is held', () => {
    const p = env({ allowedPaths: ['/opt/foo'] });
    const h = envPlanHold(hold(gateEnvEnsure(STRICT, p, ctx)), p, EMPTY, {
      ...strictOpts,
      paths: [{ path: '/opt/foo', line: 'write to /opt/foo' }],
      setupPending: false,
    });
    expect(h.nothingToApprove).toBe(false);
    expect(h.actions.map((a) => a.kind)).toEqual(['path.write']);
  });

  it('something that installs without a held action still keeps the hold (tool manager, download tick)', () => {
    const p = env();
    const base = hold(gateEnvEnsure(STRICT, p, ctx));
    const byManager = envPlanHold(
      base,
      p,
      { ...EMPTY, actions: [RECIPE] },
      {
        ...strictOpts,
        toolsByManager: true,
        setupPending: false,
      },
    );
    expect(byManager.actions).toEqual([]);
    expect(byManager.nothingToApprove).toBe(false);
    const tick = envPlanHold(
      base,
      p,
      { ...EMPTY, actions: [NODE] },
      {
        standard: false,
        toolDownloadsOk: toolDownloadsAllowed(STRICT_TICK),
        paths: [],
        setupPending: false,
      },
    );
    expect(tick.actions).toEqual([]);
    expect(tick.nothingToApprove).toBe(false);
  });
});
