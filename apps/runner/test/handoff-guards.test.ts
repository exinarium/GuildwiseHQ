import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HANDOFF_GUARDS,
  type HandoffGuard,
  type IntegrationSuite,
  IntegrationSuiteSchema,
  type ShiftBrief,
} from '@aom/shared';
import { describe, expect, it } from 'vitest';
import {
  guardArgv,
  guardSuite,
  guardSuites,
  matchingGuards,
  planGuards,
  presentGuards,
  withGuardNames,
} from '../src/checks/guards.ts';
import { type CheckLaunch, type CheckScope, guardSentence, runHandoffChecks } from '../src/checks/run.ts';
import { decideCheckServices } from '../src/sandbox/test-services.ts';
import { cleanupTmp, tmp } from './helpers.ts';

cleanupTmp();

const REPO = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const unit = (cwd: string, name = `unit ${cwd}`): IntegrationSuite =>
  IntegrationSuiteSchema.parse({
    name,
    repoId: REPO,
    kind: 'unit',
    cwd,
    cmd: ['npx', 'vitest', 'run'],
    handoffCmd: ['npx', 'vitest', 'related', '--run', '--passWithNoTests', '{files}'],
    confirmed: true,
  });
const UNITS = [unit('apps/web'), unit('apps/runner'), unit('apps/server'), unit('packages/shared')];

/** A worktree holding the given files (and every guard test file unless `noGuards`). */
const worktree = (files: Record<string, string> = {}, noGuards = false): string => {
  const dir = tmp('aom-guards-');
  const all: Record<string, string> = { ...files };
  if (!noGuards)
    for (const g of HANDOFF_GUARDS) for (const t of g.tests) all[`${g.workspace}/${t}`] = 'export {};';
  for (const [f, text] of Object.entries(all)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
};

const names = (gs: readonly HandoffGuard[]) => gs.map((g) => g.name);

describe('matchingGuards', () => {
  it('each trigger selects exactly its guard', () => {
    const m = (p: string) => names(matchingGuards([p], HANDOFF_GUARDS));
    expect(m('apps/web/src/pages/NewPage.tsx')).toEqual(['video-screens']);
    expect(m('apps/web/src/lib/videos.ts')).toEqual(['video-screens']);
    expect(m('e2e/video/screens.json')).toEqual(['video-screens']);
    expect(m('apps/runner/src/review/x.ts')).toEqual(['private-pushes']);
    expect(m('.github/workflows/new.yml')).toEqual(['ci-audit']);
    expect(m('.github/dependabot.yml')).toEqual(['ci-audit']);
    expect(m('apps/server/src/mail/x.ts')).toEqual(['mail-paths-from']);
    expect(m('apps/server/scripts/send.ts')).toEqual(['mail-paths-from']);
  });

  it('paths in other apps and docs trigger none', () => {
    for (const p of [
      'apps/desktop/src/main.ts',
      'docs/RUNNER.md',
      'packages/shared/src/index.ts',
      'apps/runner/test/x.test.ts',
      'apps/web/package.json',
      'apps/server/test/x.test.ts',
    ])
      expect(matchingGuards([p], HANDOFF_GUARDS)).toEqual([]);
    expect(matchingGuards([], HANDOFF_GUARDS)).toEqual([]);
  });

  it('a deleted path and either side of a rename match (no "exists at head" filter); Windows separators too', () => {
    // a rename from docs/ into apps/web/src (new side) and from apps/runner/src out to docs (old side)
    expect(names(matchingGuards(['docs/a.tsx', 'apps/web/src/pages/A.tsx'], HANDOFF_GUARDS))).toEqual([
      'video-screens',
    ]);
    expect(names(matchingGuards(['apps/runner/src/old.ts', 'docs/old.ts'], HANDOFF_GUARDS))).toEqual([
      'private-pushes',
    ]);
    expect(names(matchingGuards(['apps\\web\\src\\pages\\B.tsx'], HANDOFF_GUARDS))).toEqual([
      'video-screens',
    ]);
  });

  it('returns several guards in table order', () => {
    expect(
      names(matchingGuards(['.github/workflows/ci.yml', 'apps/web/src/App.tsx'], HANDOFF_GUARDS)),
    ).toEqual(['video-screens', 'ci-audit']);
  });
});

describe('presentGuards', () => {
  it('none in a repository without the guard files; only those whose files all exist', () => {
    expect(presentGuards(worktree({}, true))).toEqual([]);
    const some = worktree({ 'apps/server/test/ci-audit.test.ts': 'x' }, true);
    expect(names(presentGuards(some))).toEqual(['ci-audit']);
    expect(names(presentGuards(worktree()))).toEqual(names(HANDOFF_GUARDS));
  });
});

describe('guardSuite and planGuards', () => {
  const g = HANDOFF_GUARDS.find((x) => x.name === 'video-screens') as HandoffGuard;
  it('picks the unit suite of the workspace, else the deepest one that contains it', () => {
    expect(guardSuite(g, UNITS)?.suite.cwd).toBe('apps/web');
    expect(guardSuite(g, [unit('.'), unit('apps')])?.suite.cwd).toBe('apps');
    expect(guardSuite(g, [unit('apps/runner')])).toBeUndefined();
    expect(guardSuites(g, [unit('.'), unit('apps/web'), unit('apps')]).map((u) => u.cwd)).toEqual([
      'apps/web',
      'apps',
      '.',
    ]);
  });

  it('a check never counts as a unit suite', () => {
    const check = { ...unit('apps/web'), kind: 'check' } as IntegrationSuite;
    expect(guardSuites(g, [check])).toEqual([]);
  });

  it('a unit suite with no handoff command runs the guard file directly with its vitest command', () => {
    const direct = { ...unit('apps/web'), handoffCmd: undefined } as IntegrationSuite;
    expect(guardSuite(g, [direct])?.argv).toEqual(['npx', 'vitest', 'run', 'src/test/video-screens.test.ts']);
    const jest = { ...direct, cmd: ['node_modules/.bin/jest', '--ci'] } as IntegrationSuite;
    expect(guardArgv(jest, ['a.test.ts'])).toEqual(['node_modules/.bin/jest', '--ci', 'a.test.ts']);
  });

  it('a package-script unit command runs the guard file when its script is a vitest or jest run (npm gets --)', () => {
    const wt = worktree({
      'apps/runner/package.json': JSON.stringify({
        scripts: { test: 'vitest run --passWithNoTests', watch: 'vitest --watch', lint: 'biome check' },
      }),
    });
    const s = (cmd: string[]) => ({ ...unit('apps/runner'), cmd, handoffCmd: undefined }) as IntegrationSuite;
    const f = ['test/private-pushes.test.ts'];
    expect(guardArgv(s(['pnpm', 'test']), f, wt)).toEqual(['pnpm', 'test', 'test/private-pushes.test.ts']);
    expect(guardArgv(s(['pnpm', 'run', 'test']), f, wt)).toEqual(['pnpm', 'run', 'test', ...f]);
    expect(guardArgv(s(['yarn', 'test']), f, wt)).toEqual(['yarn', 'test', ...f]);
    expect(guardArgv(s(['npm', 'test']), f, wt)).toEqual(['npm', 'test', '--', ...f]);
    expect(guardArgv(s(['npm', 'run', 'test']), f, wt)).toEqual(['npm', 'run', 'test', '--', ...f]);
    // a watch script, a script that is no test run, an unknown script, no worktree: no command
    expect(guardArgv(s(['pnpm', 'watch']), f, wt)).toBeUndefined();
    expect(guardArgv(s(['pnpm', 'lint']), f, wt)).toBeUndefined();
    expect(guardArgv(s(['pnpm', 'nope']), f, wt)).toBeUndefined();
    expect(guardArgv(s(['pnpm', 'test']), f)).toBeUndefined();
    // a command that is neither: never run whole
    expect(guardArgv(s(['make', 'test']), f, wt)).toBeUndefined();
    expect(guardArgv(s(['npx', 'vitest', 'related', '--run']), f, wt)).toBeUndefined();
    // a file that looks like a flag is passed as a path
    expect(guardArgv(s(['npx', 'vitest', 'run']), ['-x.test.ts'], wt)).toEqual([
      'npx',
      'vitest',
      'run',
      './-x.test.ts',
    ]);
  });

  it('a handoff command with {files} inside another argument is not used; the vitest command is', () => {
    const glued = {
      ...unit('apps/web'),
      handoffCmd: ['npx', 'vitest', '--files={files}'],
    } as IntegrationSuite;
    expect(guardSuite(g, [glued])?.argv).toEqual(['npx', 'vitest', 'run', 'src/test/video-screens.test.ts']);
  });

  it('only cmd (no handoff command, the GuildwiseHQ runner and server suites): private-pushes, mail-paths-from and ci-audit still plan', () => {
    const pkg = JSON.stringify({ scripts: { test: 'vitest run --passWithNoTests' } });
    const wt = worktree({ 'apps/runner/package.json': pkg, 'apps/server/package.json': pkg });
    const only = (cwd: string) =>
      ({ ...unit(cwd), cmd: ['pnpm', 'test'], handoffCmd: undefined }) as IntegrationSuite;
    const plans = planGuards({
      worktree: wt,
      changed: ['apps/runner/src/review/x.ts', 'apps/server/src/mail/y.ts', '.github/workflows/ci.yml'],
      units: [only('apps/runner'), only('apps/server')],
    });
    expect(plans.map((p) => [p.guard.name, p.skipped ?? 'run', p.argv?.join(' ')])).toEqual([
      ['video-screens', 'no_match', undefined],
      ['private-pushes', 'run', 'pnpm test test/private-pushes.test.ts'],
      ['mail-paths-from', 'run', 'pnpm test test/mail-paths-from.test.ts'],
      ['ci-audit', 'run', 'pnpm test test/ci-audit.test.ts'],
    ]);
  });

  it('no_command: the workspace has a unit suite, but its command cannot run one file', () => {
    const make = { ...unit('apps/server'), cmd: ['make', 'test'], handoffCmd: undefined } as IntegrationSuite;
    const plans = planGuards({ worktree: worktree(), changed: ['.github/workflows/ci.yml'], units: [make] });
    expect(plans.find((p) => p.guard.name === 'ci-audit')?.skipped).toBe('no_command');
  });

  it('matched guards get the suite and the handoff command with the guard file; others are skipped with the reason', () => {
    const wt = worktree();
    const plans = planGuards({
      worktree: wt,
      changed: ['apps/web/src/pages/X.tsx', 'apps/server/src/mail/y.ts'],
      units: [unit('apps/web')],
    });
    expect(plans.map((p) => [p.guard.name, p.skipped ?? 'run'])).toEqual([
      ['video-screens', 'run'],
      ['private-pushes', 'no_match'],
      ['mail-paths-from', 'no_suite'],
      ['ci-audit', 'no_match'],
    ]);
    expect(plans[0]?.argv).toEqual([
      'npx',
      'vitest',
      'related',
      '--run',
      '--passWithNoTests',
      'src/test/video-screens.test.ts',
    ]);
    expect(plans[0]?.matched).toEqual(['apps/web/src/pages/X.tsx']);
  });

  it('a guard in a parent suite gets its test path relative to that suite', () => {
    const plans = planGuards({
      worktree: worktree(),
      changed: ['.github/workflows/ci.yml'],
      units: [unit('apps')],
    });
    expect(plans.find((p) => p.guard.name === 'ci-audit')?.argv?.at(-1)).toBe('server/test/ci-audit.test.ts');
  });

  it('a fifth guard is one table entry: planned with no other change', () => {
    const fifth: HandoffGuard = {
      name: 'docs-links',
      workspace: 'packages/shared',
      tests: ['test/docs-links.test.ts'],
      triggers: ['docs/**'],
      about: 'every docs link resolves',
    };
    const wt = worktree({ 'packages/shared/test/docs-links.test.ts': 'x' });
    const plans = planGuards({
      worktree: wt,
      changed: ['docs/RUNNER.md'],
      units: UNITS,
      table: [...HANDOFF_GUARDS, fifth],
    });
    const p = plans.find((x) => x.guard.name === 'docs-links');
    expect(p?.suite?.cwd).toBe('packages/shared');
    expect(p?.argv?.at(-1)).toBe('test/docs-links.test.ts');
  });
});

// ---- runHandoffChecks with guards --------------------------------------------------------------------------------

const PASS4 = ' ✓ src/test/x.test.ts (4 tests)\n\n Test Files  1 passed (1)\n      Tests  4 passed (4)\n';
const VIDEO_FAIL = [
  ' FAIL  src/test/video-screens.test.ts > video screens > puts every page in a video, in planned or in exclude',
  'AssertionError: apps/web/src/pages/X.tsx: expected false to be true',
  ' ❯ src/test/video-screens.test.ts:40:5',
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯',
  '',
  ' Test Files  1 failed (1)',
  '      Tests  1 failed | 3 passed (4)',
  '',
].join('\n');
const PUSH_FAIL = [
  ' FAIL  test/private-pushes.test.ts > push audit > no file other than the listed ones passes a quoted push to git',
  "AssertionError: expected [ 'review/new.ts' ] to deeply equal []",
  '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯',
  ' Test Files  1 failed (1)',
  '      Tests  1 failed | 3 passed (4)',
].join('\n');

/** A launch that prints a canned output (by the last argument) and records what ran, with its options. */
function fakeLaunch(outputs: Record<string, { out: string; code?: number }>) {
  const calls: Array<{ argv: string[]; unit: boolean }> = [];
  const launch = async (argv: string[], _key: string, opts: { unit: boolean }): Promise<CheckLaunch> => {
    calls.push({ argv, unit: opts.unit });
    const o = outputs[argv.at(-1) as string] ?? { out: PASS4 };
    return {
      cmd: process.execPath,
      args: ['-e', `process.stdout.write(${JSON.stringify(o.out)}); process.exit(${o.code ?? 0})`],
      env: { PATH: process.env.PATH ?? '' },
    };
  };
  return { launch, calls };
}

const builderScope: CheckScope = {
  mayEdit: (p) => !p.startsWith('e2e/'),
  ownerOf: (p) => (p.startsWith('e2e/') ? 'tester' : 'builder'),
  defer: true,
};
const testerScope: CheckScope = {
  mayEdit: () => true,
  ownerOf: () => 'builder',
  defer: false,
  reportHint: 'Report it with `aom test fail`.',
};

const base = (wt: string, changedPaths: string[]) => ({
  suites: [],
  worktree: wt,
  changedPaths,
  headSha: 'a'.repeat(40),
  logDir: join(wt, '.logs'),
});

describe('runHandoffChecks with guard tests', () => {
  it('a matching diff runs the guard file in its workspace as a unit launch, before the related run, with its own row', async () => {
    const wt = worktree({ 'apps/web/src/pages/X.tsx': 'x' });
    const { launch, calls } = fakeLaunch({});
    const r = await runHandoffChecks({
      ...base(wt, ['apps/web/src/pages/X.tsx']),
      units: UNITS,
      guardUnits: UNITS,
      launch,
    });
    expect(calls.map((c) => c.argv.at(-1))).toEqual(['src/test/video-screens.test.ts', 'src/pages/X.tsx']);
    expect(calls.every((c) => c.unit)).toBe(true);
    const row = r.evidence.find((e) => e.name === 'guard video-screens');
    expect(row).toMatchObject({
      kind: 'unit',
      cwd: 'apps/web',
      status: 'passed',
      summary: 'passed: 4 tests in 1 file',
    });
    expect(r.blocking).toEqual([]);
    expect(r.guards).toEqual([
      { name: 'video-screens', ran: true, status: 'passed', counts: '4 tests in 1 file' },
      { name: 'private-pushes', ran: false, skipped: 'no_match' },
      { name: 'mail-paths-from', ran: false, skipped: 'no_match' },
      { name: 'ci-audit', ran: false, skipped: 'no_match' },
    ]);
    expect(r.summary).toContain(
      'Guard tests: video-screens passed (4 tests in 1 file); skipped, no changed path matched: private-pushes, mail-paths-from, ci-audit.',
    );
  });

  it('a failing guard refuses, naming the guard, its file, what it checks and the failing assertion', async () => {
    const wt = worktree({ 'apps/runner/src/review/new.ts': 'x' });
    const { launch } = fakeLaunch({ 'test/private-pushes.test.ts': { out: PUSH_FAIL, code: 1 } });
    const r = await runHandoffChecks({
      ...base(wt, ['apps/runner/src/review/new.ts']),
      units: UNITS,
      guardUnits: UNITS,
      launch,
      scope: builderScope,
    });
    expect(r.blocking.map((e) => e.name)).toEqual(['guard private-pushes']);
    expect(r.refusal).toContain('the guard "private-pushes" (apps/runner/test/private-pushes.test.ts)');
    expect(r.refusal).toContain('pushes go through the private merge repository');
    expect(r.refusal).toContain('It ran because the card changed apps/runner/src/review/new.ts.');
    expect(r.refusal).toContain(
      "FAIL apps/runner/test/private-pushes.test.ts > push audit > no file other than the listed ones passes a quoted push to git: AssertionError: expected [ 'review/new.ts' ] to deeply equal []",
    );
    expect(r.refusal).toContain(
      'Guard tests: private-pushes failed (1 failed, 3 passed of 4 tests in 1 file)',
    );
    expect(r.couldNotRun).toEqual([]);
  });

  it('a .github-only diff runs ci-audit in the server suite, and its failure refuses', async () => {
    const wt = worktree();
    const { launch, calls } = fakeLaunch({
      'test/ci-audit.test.ts': {
        out: ' FAIL  test/ci-audit.test.ts > ci > runs on pull requests and main only\nAssertionError: workflow_dispatch\n Tests  1 failed | 4 passed (5)\n',
        code: 1,
      },
    });
    const r = await runHandoffChecks({
      ...base(wt, ['.github/workflows/ci.yml']),
      units: UNITS,
      guardUnits: UNITS,
      launch,
      scope: builderScope,
    });
    expect(calls.map((c) => c.argv.at(-1))).toEqual(['test/ci-audit.test.ts']);
    expect(r.blocking.map((e) => [e.name, e.cwd])).toEqual([['guard ci-audit', 'apps/server']]);
    expect(r.refusal).toContain('the guard "ci-audit"');
  });

  it('a builder: a failing video-screens guard (fix in e2e/video/screens.json) is deferred to the tester; a tester is refused', async () => {
    const wt = worktree({ 'apps/web/src/pages/X.tsx': 'x' });
    const outputs = { 'src/test/video-screens.test.ts': { out: VIDEO_FAIL, code: 1 } };
    const b = await runHandoffChecks({
      ...base(wt, ['apps/web/src/pages/X.tsx']),
      guardUnits: UNITS,
      launch: fakeLaunch(outputs).launch,
      scope: builderScope,
    });
    const row = b.evidence.find((e) => e.name === 'guard video-screens');
    expect(row?.status).toBe('deferred');
    expect(row?.owedBy).toBe('tester');
    expect(row?.owed?.[0]).toContain('apps/web/src/pages/X.tsx: expected false to be true');
    expect(row?.summary).toContain('the fix is in e2e/video/screens.json');
    expect(b.blocking).toEqual([]);
    expect(b.summary).toContain('video-screens failed (deferred)');

    const t = await runHandoffChecks({
      ...base(wt, ['apps/web/src/pages/X.tsx']),
      headSha: 'b'.repeat(40),
      guardUnits: UNITS,
      launch: fakeLaunch(outputs).launch,
      scope: testerScope,
    });
    expect(t.blocking.map((e) => e.name)).toEqual(['guard video-screens']);
    expect(t.refusal).toContain('the guard "video-screens" (apps/web/src/test/video-screens.test.ts)');
    expect(t.refusal).toContain('puts every page in a video, in planned or in exclude: AssertionError');
  });

  it('a unit suite with only cmd (no handoff command) still runs the guard file, and a failure refuses', async () => {
    const pkg = JSON.stringify({ scripts: { test: 'vitest run --passWithNoTests' } });
    const wt = worktree({
      'apps/runner/package.json': pkg,
      'apps/server/package.json': pkg,
      'apps/runner/src/review/new.ts': 'export {};',
    });
    const only = (cwd: string) =>
      ({ ...unit(cwd), cmd: ['pnpm', 'test'], handoffCmd: undefined }) as IntegrationSuite;
    const units = [only('apps/runner'), only('apps/server')];
    const { launch, calls } = fakeLaunch({ 'test/private-pushes.test.ts': { out: PUSH_FAIL, code: 1 } });
    const r = await runHandoffChecks({
      ...base(wt, ['apps/runner/src/review/new.ts', '.github/workflows/ci.yml']),
      units,
      guardUnits: units,
      scope: builderScope,
      launch,
    });
    expect(calls.map((c) => [c.argv.join(' '), c.unit])).toEqual([
      ['pnpm test test/private-pushes.test.ts', true],
      ['pnpm test test/ci-audit.test.ts', true],
    ]);
    expect(r.evidence.find((e) => e.name === 'guard ci-audit')?.status).toBe('passed');
    expect(r.evidence.find((e) => e.name === 'guard private-pushes')?.status).toBe('failed');
    // the suites themselves still do not run at handoff
    expect(r.evidence.find((e) => e.name === 'unit apps/runner')?.status).toBe('regression_only');
    expect(r.refusal).toContain('the guard "private-pushes" (apps/runner/test/private-pushes.test.ts)');
    expect(r.summary).toContain('Guard tests:');
  });

  it('guards still run, with their full command, when the related run is narrowed', async () => {
    const files: Record<string, string> = {
      'apps/runner/package.json': '{}',
      'apps/runner/src/a.ts': 'export {};',
    };
    for (let n = 0; n < 6; n++) files[`apps/runner/test/t${n}.test.ts`] = 'export {};';
    const wt = worktree(files);
    const { launch, calls } = fakeLaunch({});
    const r = await runHandoffChecks({
      ...base(wt, ['apps/runner/package.json', 'apps/runner/src/a.ts']),
      units: [unit('apps/runner')],
      guardUnits: [unit('apps/runner')],
      launch,
    });
    const related = r.evidence.find((e) => e.name === 'unit apps/runner');
    expect(related?.narrowed).toBeDefined();
    expect(calls[0]?.argv).toEqual([
      'npx',
      'vitest',
      'related',
      '--run',
      '--passWithNoTests',
      'test/private-pushes.test.ts',
    ]);
    expect(r.evidence.find((e) => e.name === 'guard private-pushes')?.status).toBe('passed');
  });

  it('a guard that cannot start is could-not-run; exit 0 with no tests counted is an error, never a pass', async () => {
    const wt = worktree();
    const missing = await runHandoffChecks({
      ...base(wt, ['.github/workflows/ci.yml']),
      guardUnits: UNITS,
      launch: async () => ({ cmd: 'aom-no-such-tool-xyz', args: [], env: { PATH: '' } }),
    });
    expect(missing.blocking[0]).toMatchObject({ name: 'guard ci-audit', status: 'error' });
    expect(missing.couldNotRun.map((c) => c.name)).toEqual(['guard ci-audit']);

    const notFound = await runHandoffChecks({
      ...base(wt, ['.github/workflows/ci.yml']),
      headSha: 'c'.repeat(40),
      guardUnits: UNITS,
      launch: fakeLaunch({ 'test/ci-audit.test.ts': { out: 'sh: 1: npx: not found\n', code: 127 } }).launch,
    });
    expect(notFound.couldNotRun.map((c) => c.name)).toEqual(['guard ci-audit']);
    expect(notFound.blocking[0]?.summary).toContain('missing tool');

    const empty = await runHandoffChecks({
      ...base(wt, ['.github/workflows/ci.yml']),
      headSha: 'd'.repeat(40),
      guardUnits: UNITS,
      launch: fakeLaunch({ 'test/ci-audit.test.ts': { out: 'No test files found, exiting with code 0\n' } })
        .launch,
    });
    expect(empty.blocking[0]).toMatchObject({ name: 'guard ci-audit', status: 'error' });
    expect(empty.blocking[0]?.summary).toContain('did not run (no tests counted)');
    expect(empty.couldNotRun.map((c) => c.name)).toEqual(['guard ci-audit']);
  });

  it('a second run at the same head does not run the guard again (cache)', async () => {
    const wt = worktree();
    const cache = new Map();
    const first = fakeLaunch({});
    await runHandoffChecks({
      ...base(wt, ['.github/x.yml']),
      guardUnits: UNITS,
      launch: first.launch,
      cache,
    });
    const second = fakeLaunch({});
    const r = await runHandoffChecks({
      ...base(wt, ['.github/x.yml']),
      guardUnits: UNITS,
      launch: second.launch,
      cache,
    });
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    expect(r.guards[3]).toMatchObject({ name: 'ci-audit', ran: true, status: 'passed' });
  });

  it('no matching diff: the same jobs in the same order as without guards, and every guard listed as skipped', async () => {
    const wt = worktree({ 'packages/shared/src/a.ts': 'x' });
    const without = fakeLaunch({});
    const a = await runHandoffChecks({
      ...base(wt, ['packages/shared/src/a.ts', 'docs/x.md']),
      units: UNITS,
      launch: without.launch,
    });
    const withG = fakeLaunch({});
    const b = await runHandoffChecks({
      ...base(wt, ['packages/shared/src/a.ts', 'docs/x.md']),
      headSha: 'e'.repeat(40),
      units: UNITS,
      guardUnits: UNITS,
      launch: withG.launch,
    });
    expect(withG.calls).toEqual(without.calls);
    expect(b.evidence.map((e) => e.name)).toEqual(a.evidence.map((e) => e.name));
    expect(a.guards).toEqual([]);
    expect(a.summary).not.toContain('Guard tests');
    expect(b.guards.every((g) => !g.ran && g.skipped === 'no_match')).toBe(true);
    expect(b.summary).toContain(
      'Guard tests: skipped, no changed path matched: video-screens, private-pushes, mail-paths-from, ci-audit.',
    );
  });

  it('a repository without the guard files gets no guard and no sentence', async () => {
    const wt = worktree({}, true);
    const { launch, calls } = fakeLaunch({});
    const r = await runHandoffChecks({
      ...base(wt, ['.github/workflows/ci.yml']),
      guardUnits: UNITS,
      launch,
    });
    expect(calls).toEqual([]);
    expect(r.guards).toEqual([]);
    expect(r.summary).toBe('');
  });
});

describe('guardSentence', () => {
  it('names the guards with no unit suite here', () => {
    expect(guardSentence([{ name: 'ci-audit', ran: false, skipped: 'no_suite' }])).toBe(
      'Guard tests: skipped, no unit suite for its workspace here: ci-audit.',
    );
    expect(guardSentence([])).toBe('');
  });
});

describe('test services for a tester running guards', () => {
  it('a tester gets the declared services only when its handoff runs guard tests', () => {
    const services = [{ name: 'pg', host: '127.0.0.1', port: 5433 }] as never;
    const i = {
      services,
      kind: 'card',
      roleKey: 'tester',
      isDevops: false,
      platform: 'linux' as const,
      runnerPorts: new Set<number>(),
    };
    expect(decideCheckServices(i)).toEqual([]);
    expect(decideCheckServices({ ...i, testerGuards: true }).map((d) => d.name)).toEqual(['pg']);
    expect(decideCheckServices({ ...i, roleKey: 'reviewer', testerGuards: true })).toEqual([]);
  });
});

describe('the guard checklist in the shift prompt', () => {
  const brief = (role: string, guards?: string[]): ShiftBrief =>
    ({
      card: {
        ref: 'GWP-1',
        title: 't',
        type: 'feature',
        riskTier: 'small',
        reworkRound: 0,
        fields: {},
        dependencies: [],
      },
      role: { key: role, name: role },
      shift: { stage: 'build', outcomes: [] },
      handoffs: [],
      reviewComments: [],
      thread: [],
      checks: { suites: [], detect: false, ...(guards ? { guards } : {}) },
    }) as unknown as ShiftBrief;

  it('withGuardNames fills the present guards for a builder and a tester only', () => {
    const wt = worktree();
    expect(withGuardNames(brief('builder'), wt).checks?.guards).toEqual(names(HANDOFF_GUARDS));
    expect(withGuardNames(brief('tester'), wt).checks?.guards).toEqual(names(HANDOFF_GUARDS));
    expect(withGuardNames(brief('reviewer'), wt).checks?.guards).toBeUndefined();
    expect(withGuardNames(brief('builder'), worktree({}, true)).checks?.guards).toBeUndefined();
    expect(withGuardNames(brief('builder'), undefined).checks?.guards).toBeUndefined();
  });
});
