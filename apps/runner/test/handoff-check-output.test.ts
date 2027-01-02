import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntegrationSuiteSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type CheckLaunch, runHandoffChecks } from '../src/checks/run.ts';
import { cleanupTmp, tmp } from './helpers.ts';

/** GWP-879: a check that ran without a verdict shows the first lines of a long output, not only the last ones. */

cleanupTmp();

const launch = async (argv: string[]): Promise<CheckLaunch> => ({
  cmd: argv[0] as string,
  args: argv.slice(1),
  env: { PATH: process.env.PATH ?? '' },
});

const run = (script: string) => {
  const worktree = tmp('aom-out-wt-');
  mkdirSync(join(worktree, 'src'), { recursive: true });
  writeFileSync(join(worktree, 'src', 'a.ts'), 'x\n');
  return runHandoffChecks({
    suites: [
      IntegrationSuiteSchema.parse({
        name: 'typecheck 2',
        repoId: '019e3f6a-7b1c-7a2d-8c3e-0123456789a1',
        kind: 'check',
        cmd: ['sh', '-c', script],
      }),
    ],
    worktree,
    logDir: join(tmp('aom-out-log-'), 'checks'),
    changedPaths: ['src/a.ts'],
    headSha: 'abcdef1234567890',
    launch,
  });
};

describe('the first lines of a check output', () => {
  it('a long output: head holds the first 10 lines (ANSI removed), tail the last 20, the refusal prints both', async () => {
    const r = await run(
      `printf '\\033[31mfirst-reason\\033[0m\\n'; for i in $(seq 1 40); do echo "line $i"; done; exit 1`,
    );
    const ev = r.evidence[0];
    expect(ev?.status).toBe('error');
    expect(ev?.head).toHaveLength(10);
    expect(ev?.head?.[0]).toBe('first-reason');
    expect(ev?.head?.[9]).toBe('line 9');
    expect(ev?.tail).toHaveLength(20);
    expect(ev?.tail?.[19]).toBe('line 40');
    expect(r.refusal).toContain('First lines of its output:\n  first-reason\n  line 1');
    expect(r.refusal).toContain('Last lines of its output:');
    expect(r.refusal.indexOf('First lines of its output:')).toBeLessThan(
      r.refusal.indexOf('Last lines of its output:'),
    );
    expect(r.refusal).not.toContain('\u001b');
  });

  it('a short output: no head (the tail already holds all of it), the refusal has no "First lines"', async () => {
    const r = await run(`for i in 1 2 3 4 5; do echo "line $i"; done; exit 1`);
    const ev = r.evidence[0];
    expect(ev?.status).toBe('error');
    expect(ev?.head).toBeUndefined();
    expect(ev?.tail).toEqual(['line 1', 'line 2', 'line 3', 'line 4', 'line 5']);
    expect(r.refusal).not.toContain('First lines of its output:');
    expect(r.refusal).toContain('Last lines of its output:\n  line 1');
  });

  it('a passing check carries neither', async () => {
    const r = await run(`for i in $(seq 1 40); do echo "line $i"; done; exit 0`);
    expect(r.evidence[0]?.status).toBe('passed');
    expect(r.evidence[0]?.head).toBeUndefined();
    expect(r.evidence[0]?.tail).toBeUndefined();
  });
});
