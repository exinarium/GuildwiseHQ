import { describe, expect, it } from 'vitest';
import {
  MERGE_CHECK_BATCH_MAX,
  MergeCheckJobSchema,
  type MergeCheckResult,
  MergeCheckResultSchema,
  MergeCheckSuiteResultSchema,
  mergeCheckVerdict,
} from '../src/index.ts';

/** The merge-check job contract: job, result and the one verdict helper. */

const U = '018f0000-0000-7000-8000-00000000000a';
const SHA = 'a'.repeat(40);
const suite = { name: 'unit', repoId: U, cwd: '.', cmd: ['pnpm', 'test'], kind: 'unit' as const };
const job = (over: Record<string, unknown> = {}) => ({
  jobId: U,
  purpose: 'merge',
  projectId: U,
  projectKey: 'GWP',
  repo: { id: U, name: 'GuildwiseHQ', remoteUrlNormalized: 'github.com/o/r' },
  base: { branch: 'development', commit: SHA },
  merges: [{ ref: 'GWP-1', branch: 'card/gwp-1', commit: 'b'.repeat(40) }],
  tests: [{ suite }],
  ...over,
});
const suiteResult = (outcome: string) => ({
  name: 'unit',
  outcome,
  reason: null,
  passed: 1,
  failed: 0,
  skipped: 0,
  durationMs: 5,
  failing: [],
  outputTail: null,
  log: null,
});
const result = (over: Partial<MergeCheckResult> = {}): MergeCheckResult =>
  MergeCheckResultSchema.parse({
    jobId: U,
    status: 'done',
    reason: null,
    reasonKind: null,
    tested: { base: SHA, merges: [], commit: SHA, tree: SHA },
    conflict: null,
    suites: [suiteResult('passed')],
    attempts: 1,
    startedAt: 1,
    finishedAt: 2,
    durationMs: 1,
    ...over,
  });

describe('MergeCheckJobSchema', () => {
  it('takes a job with card branches in order and defaults the test services', () => {
    const j = MergeCheckJobSchema.parse(job());
    expect(j.testServices).toEqual([]);
    expect(j.merges.map((m) => m.ref)).toEqual(['GWP-1']);
  });

  it('takes a job with no merge (the working branch alone)', () => {
    expect(MergeCheckJobSchema.safeParse(job({ merges: [], purpose: 'baseline' })).success).toBe(true);
  });

  it('refuses a short commit id, too many merges, no test and an empty file list', () => {
    expect(MergeCheckJobSchema.safeParse(job({ base: { branch: 'd', commit: 'abc' } })).success).toBe(false);
    const many = Array.from({ length: MERGE_CHECK_BATCH_MAX + 1 }, (_, i) => ({
      ref: `GWP-${i}`,
      branch: `b${i}`,
      commit: SHA,
    }));
    expect(MergeCheckJobSchema.safeParse(job({ merges: many })).success).toBe(false);
    expect(MergeCheckJobSchema.safeParse(job({ tests: [] })).success).toBe(false);
    expect(MergeCheckJobSchema.safeParse(job({ tests: [{ suite, files: [] }] })).success).toBe(false);
  });

  it('takes a SHA-256 commit id', () => {
    expect(
      MergeCheckJobSchema.safeParse(job({ base: { branch: 'd', commit: 'c'.repeat(64) } })).success,
    ).toBe(true);
  });
});

describe('MergeCheckSuiteResultSchema', () => {
  it('has timed_out as its own outcome', () => {
    expect(MergeCheckSuiteResultSchema.parse(suiteResult('timed_out')).outcome).toBe('timed_out');
  });
});

describe('mergeCheckVerdict', () => {
  it('is passed only when done and every suite passed', () => {
    expect(mergeCheckVerdict(result())).toBe('passed');
  });

  it('is failed when a suite failed', () => {
    expect(
      mergeCheckVerdict(result({ suites: [suiteResult('passed'), suiteResult('failed')] as never })),
    ).toBe('failed');
  });

  it('is never green for a timeout, a suite that could not run, a cancel, not run or no suite', () => {
    expect(mergeCheckVerdict(result({ suites: [suiteResult('timed_out')] as never }))).toBe('no_verdict');
    expect(mergeCheckVerdict(result({ suites: [suiteResult('could_not_run')] as never }))).toBe('no_verdict');
    expect(mergeCheckVerdict(result({ status: 'timed_out', reasonKind: 'limit' }))).toBe('no_verdict');
    expect(mergeCheckVerdict(result({ status: 'cancelled' }))).toBe('no_verdict');
    expect(mergeCheckVerdict(result({ status: 'not_run', reasonKind: 'interrupted' }))).toBe('no_verdict');
    expect(mergeCheckVerdict(result({ suites: [] }))).toBe('no_verdict');
  });

  it('says conflict for a merge conflict, never a test failure', () => {
    expect(
      mergeCheckVerdict(
        result({ status: 'conflict', tested: null, suites: [], conflict: { ref: 'GWP-1', files: ['a.ts'] } }),
      ),
    ).toBe('conflict');
  });
});
