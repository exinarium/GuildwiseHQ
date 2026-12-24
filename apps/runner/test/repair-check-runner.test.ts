import type { CheckEvidence, RepairCheck } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import type { RunChecksInput, RunChecksResult } from '../src/checks/run.ts';
import { REGRESSION_ONLY_SUMMARY, runRepairCheckWith, statusOf } from '../src/devops/repair/check-runner.ts';
import { cleanupTmp, makeRepo } from './helpers.ts';

cleanupTmp();

const row = (name: string, status: CheckEvidence['status'], summary = ''): CheckEvidence =>
  ({
    name,
    command: 'x',
    cwd: '.',
    kind: 'unit',
    status,
    exitCode: status === 'passed' ? 0 : null,
    durationMs: 10,
    summary,
    introduced: [],
    elsewhere: [],
    elsewhereCount: 0,
  }) as CheckEvidence;

const result = (evidence: CheckEvidence[], extra: Partial<RunChecksResult> = {}): RunChecksResult => ({
  evidence,
  blocking: [],
  refusal: '',
  summary: evidence.map((e) => `${e.name} ${e.status}`).join(', '),
  couldNotRun: [],
  guards: [],
  ...extra,
});

const suite = { repoId: 'repo-1', destructive: false, confirmed: true };
const typecheck: RepairCheck = {
  name: 'typecheck',
  kind: 'check',
  suite: { ...suite, name: 'typecheck', kind: 'check', cmd: ['tsc'], cwd: '.', timeoutMin: 5 },
};
const unitRunner: RepairCheck = {
  name: 'unit apps/runner',
  kind: 'unit',
  // no handoff command: the handoff checks only list it as regression-only
  suite: {
    ...suite,
    name: 'unit apps/runner',
    kind: 'unit',
    cmd: ['vitest', 'run'],
    cwd: 'apps/runner',
    timeoutMin: 30,
  },
};

function input(check: RepairCheck) {
  const repo = makeRepo();
  return {
    check,
    worktree: repo.clone,
    headSha: 'a'.repeat(40),
    logDir: '/logs/x',
    signal: new AbortController().signal,
  };
}

async function runWith(check: RepairCheck, r: RunChecksResult) {
  const seen: RunChecksInput[] = [];
  let t = 1000;
  const out = await runRepairCheckWith(input(check), {
    launch: async () => {
      throw new Error('never launched by the fake run');
    },
    run: async (i) => {
      seen.push(i);
      return r;
    },
    now: () => (t += 500),
  });
  return { out, seen };
}

describe('restart-check: runRepairCheckWith', () => {
  it('reports a passing check as passed, with only its own suite and no cache', async () => {
    const { out, seen } = await runWith(typecheck, result([row('typecheck', 'passed', '0 errors')]));
    expect(out.status).toBe('passed');
    expect(out.summary).toBe('typecheck: passed: 0 errors');
    expect(out.durationMs).toBe(500);
    expect(out.logPath).toBe('/logs/x');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.suites.map((s) => s.name)).toEqual(['typecheck']);
    expect(seen[0]?.units).toBeUndefined();
    expect(seen[0]?.cache).toBeUndefined();
  });

  it('reports a failing check as failed with its findings', async () => {
    const { out } = await runWith(
      typecheck,
      result([row('typecheck', 'failed', 'src/a.ts(1,1): error TS2322'), row('lint', 'passed')]),
    );
    expect(out.status).toBe('failed');
    expect(out.summary).toContain('TS2322');
    expect(out.summary).not.toContain('lint');
  });

  it('never reports a regression-only suite as passed: it did not run', async () => {
    const { out, seen } = await runWith(
      unitRunner,
      result([row('unit apps/runner', 'regression_only', 'not run at handoff: runs at regression')]),
    );
    expect(out.status).toBe('skipped');
    expect(out.summary).toBe(`unit apps/runner: ${REGRESSION_ONLY_SUMMARY}`);
    expect(seen[0]?.units?.map((u) => u.name)).toEqual(['unit apps/runner']);
    expect(seen[0]?.suites).toEqual([]);
  });

  it('reports skipped when the named check has no row, and the pack check when it does not apply', async () => {
    const { out } = await runWith(typecheck, result([], { summary: '' }));
    expect(out.status).toBe('skipped');
    expect(out.summary).toBe('typecheck did not run: nothing ran');
    const pack = await runWith({ name: 'assistant pack', kind: 'pack' }, result([]));
    expect(pack.out.status).toBe('skipped');
    expect(pack.out.summary).toContain('does not apply');
  });

  it('reports a stopped run as timeout, not as a verdict', async () => {
    const { out } = await runWith(typecheck, result([row('typecheck', 'passed')], { aborted: true }));
    expect(out.status).toBe('timeout');
    expect(out.summary).toContain('ran out of its time');
  });

  it('refuses to run a non-pack check the server sent no command for', async () => {
    let ran = 0;
    const out = await runRepairCheckWith(input({ name: 'lint', kind: 'check' }), {
      launch: async () => {
        throw new Error('no');
      },
      run: async () => {
        ran++;
        return result([]);
      },
    });
    expect(out.status).toBe('error');
    expect(ran).toBe(0);
  });

  it('maps each evidence status: only a real pass is passed', () => {
    expect(statusOf(row('a', 'passed'))).toBe('passed');
    expect(statusOf(row('a', 'regression_only'))).toBe('skipped');
    expect(statusOf(row('a', 'deferred'))).toBe('failed');
    expect(statusOf(row('a', 'failed'))).toBe('failed');
    expect(statusOf(row('a', 'timeout'))).toBe('timeout');
    expect(statusOf(row('a', 'error'))).toBe('error');
  });
});
