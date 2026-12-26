import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type BriefSuiteJob,
  copySuiteResults,
  suiteFailProblem,
  suiteJobInstructions,
  suiteJobNoteBlock,
  suitePassProblem,
} from '../src/shifts/suite-results.ts';

const JOB = '6f1c2d3e-0000-4000-8000-000000000001';
const counts = { passed: 8, failed: 2, skipped: 0, notRun: 0, timedOut: 0, total: 10 };
const job = (over: Partial<BriefSuiteJob> = {}): BriefSuiteJob => ({
  jobId: JOB,
  status: 'done',
  verdict: 'failed',
  commit: 'abcdef1234567890',
  counts,
  batches: [{ seq: 1, targets: ['chromium'], runsIn: 'sandbox', status: 'failed', reason: null, counts }],
  notRun: [{ what: 'deploy-setup', reason: 'not run: no Docker', tests: 3 }],
  resultsSha256: null,
  ...over,
});
const test = (file: string, title: string, status: string) => ({
  suite: 'e2e',
  project: 'chromium',
  file,
  title,
  status,
  durationMs: 10,
  batch: 1,
  commit: 'abcdef1234567890',
});

describe('suite job results for the tester', () => {
  it('copies the files and refuses a file that does not match the server hash', () => {
    const root = mkdtempSync(join(tmpdir(), 'suite-res-'));
    const tmp = mkdtempSync(join(tmpdir(), 'suite-tmp-'));
    const dir = join(root, 'suite-jobs', JOB);
    mkdirSync(dir, { recursive: true });
    const body = JSON.stringify([test('a.spec.ts', 'one', 'failed')]);
    writeFileSync(join(dir, 'tests.json'), body);
    writeFileSync(join(dir, 'summary.json'), '{}');
    const sha = createHash('sha256').update(body).digest('hex');
    const copy = copySuiteResults(root, job({ resultsSha256: sha }), tmp);
    expect(copy?.tests).toHaveLength(1);
    expect(readFileSync(join(copy!.dir, 'summary.json'), 'utf8')).toBe('{}');
    expect(copySuiteResults(root, job({ resultsSha256: 'x'.repeat(64) }), tmp)).toBeNull();
    expect(copySuiteResults(join(root, 'nowhere'), job(), tmp)).toBeNull();
    expect(existsSync(join(tmp, 'suite-results', 'tests.json'))).toBe(true);
  });

  it('refuses a pass unless the job passed', () => {
    expect(suitePassProblem(job())).toMatch(/did not pass/);
    expect(suitePassProblem(job({ verdict: 'incomplete' }))).toMatch(/incomplete/);
    expect(suitePassProblem(job({ verdict: 'passed' }))).toBeNull();
  });

  it('refuses a failure report that leaves a failed test unnamed', () => {
    const tests = [
      test('a.spec.ts', 'one', 'failed'),
      test('b.spec.ts', 'two', 'timed_out'),
      test('c.spec.ts', 'three', 'passed'),
    ] as never;
    const none = suiteFailProblem(job(), tests, 'Bug: x\nTest: a.spec.ts > one\nbody');
    expect(none).toMatch(/b\.spec\.ts > two/);
    expect(none).not.toMatch(/a\.spec\.ts > one/);
    expect(
      suiteFailProblem(
        job(),
        tests,
        'Bug: x\nTest: a.spec.ts > one\nNot filed: b.spec.ts > two: the test waits for a mailbox',
      ),
    ).toBeNull();
  });

  it('refuses a failure report when the job passed and lets an incomplete job report with no failed test', () => {
    expect(suiteFailProblem(job({ verdict: 'passed' }), [], 'x')).toMatch(/aom test pass/);
    expect(
      suiteFailProblem(job({ verdict: 'incomplete' }), [test('a', 'b', 'not_run')] as never, 'n'),
    ).toBeNull();
  });

  it('says in the prompt that the suite already ran, and lists batches and not-run reasons', () => {
    const text = suiteJobInstructions(job(), '/x/suite-results');
    expect(text).toContain('Do not run the suite again');
    expect(text).toContain('AOM_SUITE_RESULTS');
    expect(text).toContain('not run: no Docker');
    expect(suiteJobNoteBlock(job())).toContain('batch 1');
  });

  it('puts the Excluded section on the note and in the instructions', () => {
    const excluded = [
      '- Unit suites "core": covered by CI',
      '- Hosted build: not run (not available on this computer: no build)',
    ];
    const note = suiteJobNoteBlock(job({ excluded }));
    expect(note).toMatch(/Excluded:\n- Unit suites "core": covered by CI/);
    expect(suiteJobInstructions(job({ excluded }), null)).toMatch(/Excluded \(What the regression runs/);
    expect(suiteJobNoteBlock(job())).not.toMatch(/Excluded/);
  });
});
