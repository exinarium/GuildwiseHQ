import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type CheckLaunch, runHandoffChecks } from '../src/checks/run.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/** GWP-168: a stop signal kills the running check and the result carries `aborted` instead of a verdict. */

cleanupTmp();

const REPO = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const suite = (name: string, cmd: string[]) =>
  IntegrationSuiteSchema.parse({ name, repoId: REPO, kind: 'check', cmd });
const plain = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { PATH: process.env.PATH ?? '' },
});

const run = (suites: ReturnType<typeof suite>[], signal?: AbortSignal) => {
  const worktree = tmp('aom-abort-wt-');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'a.ts'), 'x\n');
  return runHandoffChecks({
    suites,
    worktree,
    logDir: join(tmp('aom-abort-log-'), 'checks'),
    changedPaths: ['src/a.ts'],
    headSha: 'abcdef1234567890',
    launch: plain,
    ...(signal ? { signal } : {}),
  });
};

describe('runHandoffChecks with a stop signal (GWP-168)', () => {
  it('kills a running check and returns aborted; later checks are never spawned', async () => {
    const dir = tmp('aom-abort-pid-');
    const pidFile = join(dir, 'pid');
    const second = join(dir, 'second');
    const ac = new AbortController();
    const started = Date.now();
    setTimeout(() => ac.abort(), 400);
    const r = await run(
      [
        suite('lint', ['sh', '-c', `echo $$ > '${pidFile}'; exec sleep 30`]),
        suite('typecheck', ['sh', '-c', `touch '${second}'`]),
      ],
      ac.signal,
    );
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(r.aborted).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(() => process.kill(pid, 0)).toThrow();
    expect(existsSync(second)).toBe(false);
  }, 30_000);

  it('without a signal (or with one that never fires) the result has no aborted flag', async () => {
    const r = await run([suite('lint', ['true'])]);
    expect(r.aborted).toBeUndefined();
    const r2 = await run([suite('lint', ['true'])], new AbortController().signal);
    expect(r2.aborted).toBeUndefined();
    expect(r2.blocking).toEqual([]);
  });
});
