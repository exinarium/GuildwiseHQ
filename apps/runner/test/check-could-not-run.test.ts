import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type CheckLaunch, runHandoffChecks } from '../src/checks/run.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/**
 * GWP-164: `couldNotRun` keeps a check that could not run apart from one that ran and failed. `blocking`, `refusal` and
 * `summary` are unchanged by it (normal handoffs still refuse on both).
 */

cleanupTmp();

const REPO = '019e3f6a-7b1c-7a2d-8c3e-0123456789a1';
const suite = (name: string, cmd: string[], o: Record<string, unknown> = {}) =>
  IntegrationSuiteSchema.parse({ name, repoId: REPO, kind: 'check', cmd, ...o });
const plain = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { PATH: process.env.PATH ?? '' },
});

const run = (o: Partial<Parameters<typeof runHandoffChecks>[0]> & { suites: ReturnType<typeof suite>[] }) => {
  const worktree = tmp('aom-cnr-wt-');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'a.ts'), 'x\n');
  return runHandoffChecks({
    worktree,
    logDir: join(tmp('aom-cnr-log-'), 'checks'),
    changedPaths: ['src/a.ts'],
    headSha: 'abcdef1234567890',
    launch: plain,
    ...o,
  });
};

describe('runHandoffChecks couldNotRun (GWP-164)', () => {
  it('a missing tool (spawn ENOENT) could not run, and still blocks', async () => {
    const r = await run({ suites: [suite('lint', ['definitely-not-a-tool-xyz'])] });
    expect(r.blocking).toHaveLength(1);
    expect(r.refusal).not.toBe('');
    expect(r.couldNotRun).toEqual([
      { name: 'lint', command: 'definitely-not-a-tool-xyz', reason: expect.stringMatching(/^missing tool/) },
    ]);
  });

  it('exit 127 (command not found in a script) could not run', async () => {
    const r = await run({ suites: [suite('typecheck', ['sh', '-c', 'echo "tsc: not found"; exit 127'])] });
    expect(r.couldNotRun.map((c) => c.name)).toEqual(['typecheck']);
    expect(r.couldNotRun[0]?.reason).toMatch(/missing tool or script/);
  });

  it('a non-zero exit naming no file ran and failed: blocking, not in couldNotRun', async () => {
    const r = await run({ suites: [suite('lint', ['sh', '-c', 'exit 3'])] });
    expect(r.blocking).toHaveLength(1);
    expect(r.couldNotRun).toEqual([]);
  });

  it('findings ran and failed: not in couldNotRun', async () => {
    const r = await run({ suites: [suite('lint', ['sh', '-c', 'echo "src/a.ts:1:1 bad"; exit 1'])] });
    expect(r.blocking[0]?.status).toBe('failed');
    expect(r.couldNotRun).toEqual([]);
  });

  it('a launch that throws could not run', async () => {
    const r = await run({
      suites: [suite('lint', ['true'])],
      launch: async () => {
        throw new Error('no sandbox here');
      },
    });
    expect(r.couldNotRun).toEqual([{ name: 'lint', command: 'true', reason: 'no sandbox here' }]);
  });

  it('no launcher could not run', async () => {
    const r = await run({ suites: [suite('lint', ['true'])], launch: undefined });
    expect(r.couldNotRun[0]?.reason).toBe('this runner cannot run checks');
  });

  it('a timeout could not run', async () => {
    const r = await run({ suites: [suite('lint', ['sleep', '5'])], budgetMs: 1500 });
    expect(r.blocking[0]?.status).toBe('timeout');
    expect(r.couldNotRun.map((c) => c.name)).toEqual(['lint']);
  });

  it('a passing check is in neither list', async () => {
    const r = await run({ suites: [suite('lint', ['true'])] });
    expect(r.blocking).toEqual([]);
    expect(r.couldNotRun).toEqual([]);
  });
});
