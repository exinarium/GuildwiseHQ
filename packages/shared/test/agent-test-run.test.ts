import { describe, expect, it } from 'vitest';
import {
  AGENT_TEST_RUN_INSTRUCTION,
  AgentTestRunRequestSchema,
  agentTestPathProblem,
  agentTestPlan,
  agentTestRunStatusOf,
  agentTestRunText,
  annotateGapTests,
  BUILTIN_ROLES,
  ENVIRONMENT_HELP_SECTION,
  extractTestPaths,
  GAP_LAST_RUN_UNAVAILABLE,
  GAP_RUNNABLE_NOT_RUN,
  gapTestProblems,
  type IntegrationSuite,
  isTestFilePath,
  type MergeCheckResult,
  suiteForTestFile,
} from '../src/index.ts';

const REPO = '018f0000-0000-7000-8000-000000000002';
const OTHER = '018f0000-0000-7000-8000-000000000003';
const suite = (over: Partial<IntegrationSuite>): IntegrationSuite => ({
  name: 'unit',
  repoId: REPO,
  cwd: '.',
  cmd: ['vitest', 'run'],
  handoffCmd: ['vitest', 'run', '{files}'],
  kind: 'unit',
  timeoutMin: 20,
  destructive: false,
  confirmed: true,
  ...over,
});

describe('isTestFilePath', () => {
  it.each([
    'apps/runner/test/a.ts',
    'src/a.test.ts',
    'src/a.spec.tsx',
    'x/__tests__/b.mjs',
    'Foo/BarTests.cs',
    'pkg/test_x.py',
    'pkg/x_test.py',
    'cmd/x_test.go',
  ])('accepts %s', (p) => expect(isTestFilePath(p)).toBe(true));
  it.each(['src/a.ts', 'test/', 'test/*.ts', 'README.md', 'test/data.json', 'src/test.ts'])(
    'refuses %s',
    (p) => expect(isTestFilePath(p)).toBe(false),
  );
});

describe('agentTestPathProblem', () => {
  it('refuses paths that leave the repository, options, absolute paths and non-test files', () => {
    expect(agentTestPathProblem('../x.test.ts')).toBe('leaves the repository');
    expect(agentTestPathProblem('/etc/passwd')).toBe('not relative to the repository');
    expect(agentTestPathProblem('-x.test.ts')).toBe('starts with "-"');
    expect(agentTestPathProblem('a//b.test.ts')).toBe('not a normalised path');
    expect(agentTestPathProblem('a\nb.test.ts')).toBe('control characters');
    expect(agentTestPathProblem('src/a.ts')).toBe('not a test file');
    expect(agentTestPathProblem('x'.repeat(301))).toContain('longer than');
    expect(agentTestPathProblem('apps/runner/test/a.test.ts')).toBeNull();
  });
});

describe('AgentTestRunRequestSchema', () => {
  it('refuses a card, a repository or a command from the agent', () => {
    const ok = { files: ['a.test.ts'], headSha: 'a'.repeat(40) };
    expect(AgentTestRunRequestSchema.safeParse(ok).success).toBe(true);
    for (const extra of [{ card: 'GWP-1' }, { repo: 'x' }, { cmd: ['sh'] }])
      expect(AgentTestRunRequestSchema.safeParse({ ...ok, ...extra }).success).toBe(false);
    expect(AgentTestRunRequestSchema.safeParse({ ...ok, files: Array(21).fill('a.test.ts') }).success).toBe(
      false,
    );
  });
});

describe('suiteForTestFile', () => {
  const suites = [
    suite({ name: 'root' }),
    suite({ name: 'runner', cwd: 'apps/runner' }),
    suite({ name: 'no-files', cwd: 'apps/web', handoffCmd: undefined }),
    suite({ name: 'e2e', cwd: 'e2e', kind: 'e2e' as IntegrationSuite['kind'] }),
    suite({ name: 'other repo', cwd: 'apps/server', repoId: OTHER }),
    suite({ name: 'unconfirmed', cwd: 'packages/shared', confirmed: false }),
  ];
  it('takes the deepest confirmed unit suite with {files} and gives the path relative to it', () => {
    expect(suiteForTestFile(suites, REPO, 'apps/runner/test/a.test.ts')).toMatchObject({
      suite: { name: 'runner' },
      rel: 'test/a.test.ts',
    });
  });
  it('never picks a suite without {files}, of another repository, not confirmed or not unit', () => {
    expect(suiteForTestFile(suites, REPO, 'apps/web/src/a.test.tsx')).toMatchObject({
      suite: { name: 'root' },
    });
    expect(suiteForTestFile(suites, REPO, 'apps/server/test/a.test.ts')).toMatchObject({
      suite: { name: 'root' },
    });
    expect(suiteForTestFile([suites[2] as IntegrationSuite], REPO, 'apps/web/a.test.ts')).toHaveProperty(
      'problem',
    );
    expect(suiteForTestFile([suites[3] as IntegrationSuite], REPO, 'e2e/a.spec.ts')).toHaveProperty(
      'problem',
    );
  });
  it('groups the files per suite and names the files no suite runs', () => {
    const plan = agentTestPlan([suites[1] as IntegrationSuite], REPO, [
      'apps/runner/test/a.test.ts',
      'apps/runner/test/b.test.ts',
      'e2e/x.spec.ts',
    ]);
    expect(plan.tests).toEqual([{ suite: suites[1], files: ['test/a.test.ts', 'test/b.test.ts'] }]);
    expect(plan.problems[0]).toContain('no confirmed suite can run e2e/x.spec.ts');
  });
});

describe('agentTestRunText', () => {
  const result: MergeCheckResult = {
    jobId: '018f0000-0000-7000-8000-000000000009',
    status: 'done',
    reason: null,
    reasonKind: null,
    tested: {
      base: 'b'.repeat(40),
      merges: [{ ref: 'GWP-1', commit: 'c'.repeat(40) }],
      commit: 'd'.repeat(40),
      tree: 'e'.repeat(40),
    },
    conflict: null,
    suites: [
      {
        name: 'runner',
        outcome: 'failed',
        reason: null,
        passed: 9,
        failed: 1,
        skipped: 0,
        durationMs: 112_000,
        failing: [{ file: 'test/a.test.ts', name: 'refuses', message: 'expected x' }],
        outputTail: null,
        log: 'runner.log',
        files: ['test/a.test.ts'],
      },
    ],
    attempts: 1,
    startedAt: 0,
    finishedAt: 1,
    durationMs: 130_000,
  };
  it('reads the verdict from the service result', () => {
    expect(agentTestRunStatusOf(result)).toBe('failed');
    expect(agentTestRunStatusOf({ ...result, status: 'cancelled' })).toBe('cancelled');
    expect(agentTestRunStatusOf({ ...result, status: 'conflict' })).toBe('conflict');
  });
  it('prints the verdict, the suites, the failing tests and the tested commits', () => {
    const t = agentTestRunText({
      runId: result.jobId,
      status: 'failed',
      reason: null,
      files: ['apps/runner/test/a.test.ts'],
      place: null,
      suites: result.suites,
      tested: result.tested,
      conflict: null,
      durationMs: 130_000,
      baseBranch: 'development',
      cardBranch: 'gwp-1',
      queuedMs: 40_000,
    });
    expect(t).toContain('FAILED');
    expect(t).toContain('runner: FAILED, 1 failed, 9 passed, 1m 52s');
    expect(t).toContain('- test/a.test.ts > refuses: expected x');
    expect(t).toContain('Tested: development bbbbbbb + card gwp-1 ccccccc (merge ddddddd)');
    expect(t).toContain('Queued 40s, ran 2m 10s');
  });
});

describe('extractTestPaths', () => {
  it('finds test-file paths in a text', () => {
    expect(extractTestPaths('Run `apps/runner/test/a.test.ts` and e2e/x.spec.ts. Also src/a.ts')).toEqual([
      'apps/runner/test/a.test.ts',
      'e2e/x.spec.ts',
    ]);
  });
});

describe('gapTestProblems', () => {
  const item = (text: string, tests?: string[]) => ({ text, reason: 'not run', ...(tests ? { tests } : {}) });
  const runnable = (f: string) => f.startsWith('apps/runner/');
  it('names a runnable test that was not run, passed or failed', () => {
    const items = [item('the box refuses a symlink', ['apps/runner/test/box.test.ts'])];
    expect(gapTestProblems(items, runnable, [])[0]).toContain(
      'run `aom test run apps/runner/test/box.test.ts` first',
    );
    expect(
      gapTestProblems(items, runnable, [{ files: ['apps/runner/test/box.test.ts'], status: 'passed' }])[0],
    ).toContain('mark the item met');
    expect(
      gapTestProblems(items, runnable, [{ files: ['apps/runner/test/box.test.ts'], status: 'failed' }])[0],
    ).toContain('send the card back to build');
  });
  it('finds test paths in the item text and leaves tests the service cannot run alone', () => {
    expect(gapTestProblems([item('covered by apps/runner/test/a.test.ts')], runnable, [])).toHaveLength(1);
    expect(gapTestProblems([item('e2e/login.spec.ts passes')], runnable, [])).toEqual([]);
    expect(gapTestProblems([item('a manual check on the devbox')], runnable, [])).toEqual([]);
    expect(gapTestProblems([item('x', ['apps/runner/test/a.test.ts'])], () => false, [])).toEqual([]);
  });
  it('treats a file whose last run found the service unavailable as not runnable', () => {
    const runs = [
      { files: ['apps/runner/test/a.test.ts'], status: 'no_verdict' as const, unavailable: true },
    ];
    expect(gapTestProblems([item('x', ['apps/runner/test/a.test.ts'])], runnable, runs)).toEqual([]);
  });
});

describe('annotateGapTests (the owner sees no runnable test nobody ran)', () => {
  const cannotRun = (f: string) =>
    f.startsWith('apps/runner/') ? null : 'no confirmed unit suite runs this file';
  const item = (text: string, reason = 'not run', tests?: string[]) => ({
    kind: 'acceptance' as const,
    text,
    reason,
    ...(tests ? { tests } : {}),
  });
  const RUN = '0192f3a0-0000-7000-8000-0000000000aa';

  it('does not name a runnable test that was not run', () => {
    const [out] = annotateGapTests([item('apps/runner/test/box.test.ts passes.')], cannotRun, []);
    expect(out?.text).not.toContain('apps/runner/test/box.test.ts');
    expect(out?.text).toBe(`${GAP_RUNNABLE_NOT_RUN} passes.`);
    expect(out?.kind).toBe('acceptance');
  });

  it('shows the run of a runnable test that ran as proof', () => {
    const runs = [{ runId: RUN, files: ['apps/runner/test/box.test.ts'], status: 'failed' as const }];
    const [out] = annotateGapTests([item('`apps/runner/test/box.test.ts` passes')], cannotRun, runs);
    expect(out?.text).toBe('`apps/runner/test/box.test.ts (T-000000aa: FAILED in the test service)` passes');
  });

  it('marks a test the service cannot run with the reason, and leaves other text alone', () => {
    const [out] = annotateGapTests(
      [item('e2e/login.spec.ts passes', 'the tester owns ./e2e/login.spec.ts')],
      cannotRun,
      [],
    );
    expect(out?.text).toBe(
      'e2e/login.spec.ts (the test service cannot run this: no confirmed unit suite runs this file) passes',
    );
    expect(out?.reason).toContain('e2e/login.spec.ts (the test service cannot run this:');
    const plain = item('a manual check on the devbox');
    expect(annotateGapTests([plain], cannotRun, [])[0]).toBe(plain);
  });

  it('treats a last run that found the service unavailable as cannot run', () => {
    const runs = [
      { runId: RUN, files: ['apps/runner/test/a.test.ts'], status: 'no_verdict' as const, unavailable: true },
    ];
    const [out] = annotateGapTests([item('apps/runner/test/a.test.ts')], cannotRun, runs);
    expect(out?.text).toBe(
      `apps/runner/test/a.test.ts (the test service cannot run this: ${GAP_LAST_RUN_UNAVAILABLE})`,
    );
  });

  it('lists the item tests its text does not mention after the reason', () => {
    const runs = [{ runId: RUN, files: ['apps/runner/test/b.test.ts'], status: 'passed' as const }];
    const [out] = annotateGapTests(
      [
        item('the box refuses a symlink', 'no proof', [
          'apps/runner/test/a.test.ts',
          'apps/runner/test/b.test.ts',
          'e2e/x.spec.ts',
        ]),
      ],
      cannotRun,
      runs,
    );
    expect(out?.text).toBe('the box refuses a symlink');
    expect(out?.reason).toBe(
      `no proof (tests: ${GAP_RUNNABLE_NOT_RUN}; apps/runner/test/b.test.ts (T-000000aa: PASSED in the test service); e2e/x.spec.ts (the test service cannot run this: no confirmed unit suite runs this file))`,
    );
    expect(out?.reason).not.toContain('apps/runner/test/a.test.ts');
  });
});

describe('the agent instructions', () => {
  it('tell agents to run tests with aom test run instead of asking the owner', () => {
    expect(AGENT_TEST_RUN_INSTRUCTION).toContain('aom test run <test file>');
    expect(AGENT_TEST_RUN_INSTRUCTION).toContain(
      'Never ask the owner, the manager or DevOps to run a test for you',
    );
    expect(ENVIRONMENT_HELP_SECTION).toContain(
      'To run a test, use `aom test run <test file>...`, not `aom devops`',
    );
    for (const key of ['builder', 'tester', 'reviewer', 'ba']) {
      const role = BUILTIN_ROLES.find((r) => r.key === key);
      expect(role?.instructions, key).toContain('aom test run');
    }
  });

  it("the reviewer's core rule allows the aom test run exception its instructions name", () => {
    const reviewer = BUILTIN_ROLES.find((r) => r.key === 'reviewer');
    const rule = reviewer?.coreRules.find((r) => /never run its tests/i.test(r));
    expect(rule).toContain('you may run a named test file of the card with `aom test run <test file>`');
    expect(reviewer?.instructions).toContain(
      'you may run one named test file of the card with `aom test run',
    );
  });
});
