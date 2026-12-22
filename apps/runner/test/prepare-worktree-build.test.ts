import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckLaunch } from '../src/checks/run.ts';
import { defaultBuildSteps, prepareWorktree } from '../src/toolchain/prepare-worktree.ts';
import type { DepStep } from '../src/toolchain/types.ts';
import { cleanupTmp, makeRepo, sh, tmp } from './helpers.ts';

cleanupTmp();

/** Unsandboxed, like prepare-worktree.test.ts (the runner passes the run-step sandbox's `checkLaunch`). */
const launch = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { ...(process.env as Record<string, string>) },
});
const shStep = (name: string, script: string): DepStep => ({ name, cmd: 'sh', args: ['-c', script] });
const install = (script: string) => () => [{ id: 'node', steps: [shStep('fake install', script)] }];

function worktree(): string {
  const repo = makeRepo();
  writeFileSync(join(repo.clone, '.gitignore'), 'dist/\ndeps/\n');
  sh(repo.clone, 'git', ['add', '-A']);
  sh(repo.clone, 'git', ['commit', '-m', 'ignore']);
  return repo.clone;
}

describe('the build step of prepareWorktree', () => {
  it('runs after the installs, in the project folder, and the ignored output stays', async () => {
    const wt = worktree();
    const prep = await prepareWorktree({
      worktree: wt,
      launch,
      platform: 'linux',
      stacks: install('mkdir -p deps && echo i > deps/order'),
      build: {
        budgetMs: 60_000,
        steps: () => [shStep('fake build', 'mkdir -p dist && cat deps/order > dist/out')],
      },
    });
    expect(prep.steps.map((s) => [s.name, s.status])).toEqual([
      ['fake install', 'done'],
      ['fake build', 'done'],
    ]);
    expect(readFileSync(join(wt, 'dist/out'), 'utf8')).toBe('i\n');
    expect(sh(wt, 'git', ['status', '--porcelain'])).toBe('');
  });

  it('installs: false runs only the build', async () => {
    const wt = worktree();
    const prep = await prepareWorktree({
      worktree: wt,
      launch,
      platform: 'linux',
      installs: false,
      stacks: install('touch should-not-exist'),
      build: { budgetMs: 60_000, steps: () => [shStep('fake build', 'true')] },
    });
    expect(prep.steps.map((s) => s.name)).toEqual(['fake build']);
    expect(existsSync(join(wt, 'should-not-exist'))).toBe(false);
  });

  it('a build exit code fails the step with the command, the code and the output tail', async () => {
    const wt = worktree();
    const prep = await prepareWorktree({
      worktree: wt,
      launch,
      platform: 'linux',
      installs: false,
      build: {
        budgetMs: 60_000,
        steps: () => [
          {
            name: 'pnpm run build',
            cmd: 'sh',
            args: ['-c', 'echo first; for i in $(seq 1 400); do echo line$i; done; echo TYPE ERROR; exit 2'],
          },
        ],
      },
    });
    expect(prep.ok).toBe(false);
    const step = prep.steps[0];
    expect(step?.status).toBe('failed');
    expect(step?.detail).toContain('exit 2');
    expect(step?.detail).toContain('sh -c');
    expect(step?.detail).toContain('TYPE ERROR');
    expect(step?.detail).not.toContain('line1\n');
    expect((step?.detail ?? '').length).toBeLessThan(2200);
  });

  it('a build over its own limit fails with the limit named', async () => {
    const wt = worktree();
    const prep = await prepareWorktree({
      worktree: wt,
      launch,
      platform: 'linux',
      installs: false,
      build: { budgetMs: 300, steps: () => [shStep('slow build', 'sleep 5')] },
    });
    expect(prep.steps[0]).toMatchObject({ name: 'slow build', status: 'failed' });
    expect(prep.steps[0]?.detail).toMatch(/timed out: over the 1-second limit/);
  });

  it('without a launcher the build is skipped, not failed', async () => {
    const wt = worktree();
    const prep = await prepareWorktree({
      worktree: wt,
      platform: 'linux',
      installs: false,
      build: { budgetMs: 60_000, steps: () => [shStep('fake build', 'true')] },
    });
    expect(prep).toMatchObject({ ok: true, steps: [{ name: 'fake build', status: 'skipped' }] });
  });

  it('a failed install skips the build', async () => {
    const wt = worktree();
    const prep = await prepareWorktree({
      worktree: wt,
      launch,
      platform: 'linux',
      stacks: install('exit 1'),
      build: { budgetMs: 60_000, steps: () => [shStep('fake build', 'touch built')] },
    });
    expect(prep.ok).toBe(false);
    expect(prep.steps.map((s) => s.name)).toEqual(['fake install']);
    expect(existsSync(join(wt, 'built'))).toBe(false);
  });

  it('a build that leaves a new unignored file is restored last', async () => {
    const wt = worktree();
    const prep = await prepareWorktree({
      worktree: wt,
      launch,
      platform: 'linux',
      installs: false,
      build: { budgetMs: 60_000, steps: () => [shStep('fake build', 'echo x > stray.txt')] },
    });
    expect(prep.steps.map((s) => s.name)).toEqual(['fake build', 'restore changed files']);
    expect(existsSync(join(wt, 'stray.txt'))).toBe(false);
  });
});

describe('the build step of the detected stack', () => {
  const dirWith = (pkg: object, extra: Record<string, string> = {}): string => {
    const d = tmp();
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'package.json'), JSON.stringify(pkg));
    for (const [f, c] of Object.entries(extra)) writeFileSync(join(d, f), c);
    return d;
  };

  it('a root build script gives "<pm> run build"', () => {
    const d = dirWith({ packageManager: 'pnpm@9.0.0', scripts: { build: 'pnpm -r build' } });
    expect(defaultBuildSteps(d, 'linux')).toMatchObject([
      { name: 'pnpm run build', cmd: 'pnpm', args: ['run', 'build'] },
    ]);
    const n = dirWith({ scripts: { build: 'tsc' } });
    expect(defaultBuildSteps(n, 'linux')).toMatchObject([{ name: 'npm run build', cmd: 'npm' }]);
  });

  it('no build script (or an empty one) is no build', () => {
    expect(defaultBuildSteps(dirWith({ name: 'x' }), 'linux')).toEqual([]);
    expect(defaultBuildSteps(dirWith({ scripts: { build: ' ' } }), 'linux')).toEqual([]);
    expect(defaultBuildSteps(tmp(), 'linux')).toEqual([]);
  });
});
