import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUNNER_PRIVATE } from '../src/adapters/claude-policy.ts';
import { runnerPaths } from '../src/paths.ts';
import { testerShiftEnv } from '../src/sandbox/test-services.ts';
import type { PrepareWorktreeInput, PrepResult } from '../src/toolchain/prepare-worktree.ts';
import type { DepStep } from '../src/toolchain/types.ts';
import {
  buildInputs,
  decideBuild,
  ensureWorktreeBuild,
  excludedFromBuild,
  readStamp,
  stampPath,
} from '../src/toolchain/worktree-build.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

const BUILD: DepStep = { name: 'pnpm run build', cmd: 'pnpm', args: ['run', 'build'] };

function setup() {
  const repo = makeRepo();
  const wt = repo.clone;
  mkdirSync(join(wt, 'apps/server/src'), { recursive: true });
  mkdirSync(join(wt, 'packages/shared/src'), { recursive: true });
  mkdirSync(join(wt, 'e2e'), { recursive: true });
  writeFileSync(join(wt, 'package.json'), '{"scripts":{"build":"x"}}\n');
  writeFileSync(join(wt, 'pnpm-lock.yaml'), 'lock1\n');
  writeFileSync(join(wt, 'apps/server/src/x.ts'), 'a\n');
  writeFileSync(join(wt, 'packages/shared/src/y.ts'), 'a\n');
  writeFileSync(join(wt, 'e2e/a.spec.ts'), 'a\n');
  sh(wt, 'git', ['add', '-A']);
  sh(wt, 'git', ['commit', '-m', 'sources']);
  const stampDir = join(tmp(), 'worktree-builds');
  const calls: PrepareWorktreeInput[] = [];
  let result: PrepResult = { ok: true, steps: [{ name: 'pnpm run build', status: 'done', ms: 1 }] };
  const run = (over: Partial<Parameters<typeof ensureWorktreeBuild>[0]> = {}) =>
    ensureWorktreeBuild({
      worktree: wt,
      e2eGlobs: ['e2e/**'],
      stampDir,
      fresh: false,
      platform: 'linux',
      buildSteps: () => [BUILD],
      hasE2eSuite: () => true,
      prepare: async (i) => {
        calls.push(i);
        return result;
      },
      ...over,
    });
  const commit = (files: Record<string, string>) => {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(join(wt, f, '..'), { recursive: true });
      writeFileSync(join(wt, f), c);
    }
    sh(wt, 'git', ['add', '-A']);
    sh(wt, 'git', ['commit', '-m', 'change']);
  };
  return {
    wt,
    stampDir,
    calls,
    run,
    commit,
    setResult: (r: PrepResult) => {
      result = r;
    },
    head: () => sh(wt, 'git', ['rev-parse', 'HEAD']),
  };
}

describe('building a worktree for E2E', () => {
  it('no stamp: installs and builds, then writes a stamp with HEAD', async () => {
    const t = setup();
    const out = await t.run();
    expect(out.state).toBe('built');
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.installs).toBe(true);
    expect(t.calls[0]?.build?.budgetMs).toBeGreaterThan(0);
    const stamp = readStamp(stampPath(t.stampDir, t.wt), t.wt);
    expect(stamp?.commit).toBe(t.head());
    expect(out).toMatchObject({ state: 'built', commit: t.head() });
  });

  it('a matching stamp: no build, up to date at the commit', async () => {
    const t = setup();
    await t.run();
    const out = await t.run();
    expect(out).toEqual({ state: 'up_to_date', commit: t.head() });
    expect(t.calls).toHaveLength(1);
  });

  it('a source change rebuilds without installs and updates the stamp', async () => {
    const t = setup();
    await t.run();
    t.commit({ 'apps/server/src/x.ts': 'b\n' });
    expect((await t.run()).state).toBe('built');
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]?.installs).toBe(false);
    expect(readStamp(stampPath(t.stampDir, t.wt), t.wt)?.commit).toBe(t.head());
    t.commit({ 'packages/shared/src/y.ts': 'b\n' });
    expect((await t.run()).state).toBe('built');
    expect(t.calls).toHaveLength(3);
  });

  it('an uncommitted source change rebuilds', async () => {
    const t = setup();
    await t.run();
    writeFileSync(join(t.wt, 'apps/server/src/x.ts'), 'dirty\n');
    expect((await t.run()).state).toBe('built');
    expect((await t.run()).state).toBe('up_to_date');
  });

  it('a change only under e2e/ or docs/ does not rebuild', async () => {
    const t = setup();
    await t.run();
    t.commit({ 'e2e/a.spec.ts': 'changed\n', 'docs/readme.md': 'x\n' });
    writeFileSync(join(t.wt, 'e2e/new.spec.ts'), 'uncommitted\n');
    mkdirSync(join(t.wt, 'e2e/sub'), { recursive: true });
    writeFileSync(join(t.wt, 'e2e/sub/b.spec.ts'), 'uncommitted\n');
    const out = await t.run();
    expect(out.state).toBe('up_to_date');
    expect(t.calls).toHaveLength(1);
  });

  it('a package.json or lockfile change installs before the rebuild', async () => {
    const t = setup();
    await t.run();
    t.commit({ 'pnpm-lock.yaml': 'lock2\n' });
    await t.run();
    expect(t.calls[1]?.installs).toBe(true);
    writeFileSync(join(t.wt, 'package.json'), '{"scripts":{"build":"y"}}\n');
    await t.run();
    expect(t.calls[2]?.installs).toBe(true);
  });

  it('a failed build reports the step and detail, writes no stamp and keeps the old one', async () => {
    const t = setup();
    await t.run();
    const before = readStamp(stampPath(t.stampDir, t.wt), t.wt);
    t.commit({ 'apps/server/src/x.ts': 'broken\n' });
    t.setResult({
      ok: false,
      steps: [
        { name: 'pnpm run build', status: 'failed', detail: '`pnpm run build` exit 2: type error', ms: 1 },
      ],
    });
    const out = await t.run();
    expect(out).toMatchObject({
      state: 'failed',
      step: 'pnpm run build',
      detail: '`pnpm run build` exit 2: type error',
    });
    expect(readStamp(stampPath(t.stampDir, t.wt), t.wt)).toEqual(before);
    // the next shift builds again (never runs against the stale outputs)
    t.setResult({ ok: true, steps: [{ name: 'pnpm run build', status: 'done', ms: 1 }] });
    expect((await t.run()).state).toBe('built');
  });

  it('a skipped build (no run-step sandbox) is not_run and writes no stamp', async () => {
    const t = setup();
    t.setResult({
      ok: true,
      steps: [
        {
          name: 'pnpm run build',
          status: 'skipped',
          detail: 'no run-step sandbox on this workstation',
          ms: 0,
        },
      ],
    });
    const out = await t.run();
    expect(out).toMatchObject({ state: 'not_run' });
    expect(existsSyncStamp(t.stampDir, t.wt)).toBe(false);
  });

  it('a repository without a build script, or without an E2E suite, is a no-op', async () => {
    const t = setup();
    expect(await t.run({ hasE2eSuite: () => false })).toEqual({ state: 'no_build' });
    expect(await t.run({ buildSteps: () => [] })).toEqual({ state: 'no_build' });
    const plain = setup();
    writeFileSync(join(plain.wt, 'package.json'), '{"name":"x"}\n');
    expect(await plain.run({ buildSteps: undefined })).toEqual({ state: 'no_build' });
    expect(t.calls).toHaveLength(0);
    expect(plain.calls).toHaveLength(0);
  });

  it('a new worktree ignores a matching stamp; one this shift installed is not installed again', async () => {
    const t = setup();
    await t.run();
    expect((await t.run({ fresh: true })).state).toBe('built');
    expect(t.calls[1]?.installs).toBe(true);
    expect((await t.run({ fresh: true, installed: true })).state).toBe('built');
    expect(t.calls[2]?.installs).toBe(false);
  });

  it('a corrupt stamp counts as none', async () => {
    const t = setup();
    mkdirSync(t.stampDir, { recursive: true });
    writeFileSync(stampPath(t.stampDir, t.wt), '{not json');
    expect((await t.run()).state).toBe('built');
    expect(t.calls[0]?.installs).toBe(true);
  });
});

function existsSyncStamp(dir: string, wt: string): boolean {
  return existsSync(stampPath(dir, wt));
}

describe('build inputs and decision', () => {
  it('the key ignores excluded paths and ignored files', async () => {
    const t = setup();
    const ex = excludedFromBuild(['e2e/**']);
    const a = await buildInputs(t.wt, ex);
    writeFileSync(join(t.wt, '.gitignore'), 'dist/\n');
    sh(t.wt, 'git', ['add', '-A']);
    sh(t.wt, 'git', ['commit', '-m', 'ignore']);
    mkdirSync(join(t.wt, 'dist'));
    writeFileSync(join(t.wt, 'dist/out.js'), 'built\n');
    const b = await buildInputs(t.wt, ex);
    expect(b.key).not.toBe(a.key); // .gitignore is a tracked source
    writeFileSync(join(t.wt, 'dist/out.js'), 'built again\n');
    expect((await buildInputs(t.wt, ex)).key).toBe(b.key);
  });

  it('FIFOs and link cycles are never read: under e2e/ they are ignored, elsewhere they count by link text', async () => {
    const t = setup();
    const ex = excludedFromBuild(['e2e/**']);
    const a = await buildInputs(t.wt, ex);
    execFileSync('mkfifo', [join(t.wt, 'e2e/p')]);
    symlinkSync('/dev/zero', join(t.wt, 'e2e/z'));
    symlinkSync('..', join(t.wt, 'e2e/loop'));
    expect((await buildInputs(t.wt, ex)).key).toBe(a.key);
    // outside e2e/: a FIFO is skipped, a link is hashed by its target text and never followed
    execFileSync('mkfifo', [join(t.wt, 'apps/p')]);
    expect((await buildInputs(t.wt, ex)).key).toBe(a.key);
    symlinkSync('..', join(t.wt, 'apps/loop'));
    const b = await buildInputs(t.wt, ex);
    expect(b.key).not.toBe(a.key);
    symlinkSync('/dev/zero', join(t.wt, 'apps/loop2'));
    expect((await buildInputs(t.wt, ex)).key).not.toBe(b.key);
  });

  it('decideBuild', () => {
    const inputs = { commit: 'c', key: 'k', depsKey: 'd' };
    const stamp = {
      v: 1 as const,
      worktree: 'w',
      commit: 'o',
      key: 'k',
      depsKey: 'd',
      command: 'x',
      builtAt: '',
    };
    expect(decideBuild({ stamp: null, inputs, fresh: false })).toMatchObject({
      kind: 'build',
      install: true,
    });
    expect(decideBuild({ stamp, inputs, fresh: false })).toEqual({ kind: 'up_to_date', commit: 'c' });
    expect(decideBuild({ stamp, inputs, fresh: true })).toMatchObject({ kind: 'build' });
    expect(decideBuild({ stamp: { ...stamp, key: 'z' }, inputs, fresh: false })).toMatchObject({
      kind: 'build',
      install: false,
    });
    expect(decideBuild({ stamp: { ...stamp, key: 'z', depsKey: 'z' }, inputs, fresh: false })).toMatchObject({
      kind: 'build',
      install: true,
    });
  });
});

describe('the stamp stays out of the tester sandbox', () => {
  it('lives in the runner data dir, which is private to agents; the tester env is unchanged', () => {
    const root = tmp();
    const paths = runnerPaths(root);
    expect(paths.worktreeBuilds).toBe(join(root, 'worktree-builds'));
    expect(RUNNER_PRIVATE).toContain('worktree-builds');
    expect(
      stampPath(paths.worktreeBuilds, join(root, 'worktrees', 'x')).startsWith(join(root, 'worktree-builds')),
    ).toBe(true);
    const env = testerShiftEnv({
      isTester: true,
      autoBridged: false,
      tmp: join(root, 'tmp'),
      binDir: join(root, 'bin'),
    });
    expect(JSON.stringify(env)).not.toContain('worktree-builds');
    expect(readdirSync(root)).not.toContain('worktree-builds');
  });
});
