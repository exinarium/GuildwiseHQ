import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CiRunResultSchema } from '../../packages/shared/src/delivery/ci-run.ts';
import { ciRunResult } from './ci-script.ts';

const payload = {
  runId: '0190a000-0000-7000-8000-000000000001',
  commit: 'a'.repeat(40),
  sha256: 'b'.repeat(64),
};

test('a failing scripted job is a failed run with its step and log lines, and passes the runner result schema', () => {
  const r = ciRunResult(payload, {
    jobs: [
      {
        name: 'Lint',
        status: 'failed',
        failingStep: { index: 0, name: 'Biome', command: 'pnpm lint' },
        logTail: ['Found 1 error.'],
      },
      { name: 'Unit tests', status: 'passed' },
    ],
  });
  assert.equal(CiRunResultSchema.safeParse(r).success, true);
  assert.equal(r.outcome, 'failed');
  assert.equal(r.jobs[0]?.summary, 'step 1 "Biome" failed (exit 1)');
  assert.deepEqual(r.jobs[0]?.logTail, ['Found 1 error.']);
  assert.equal(r.jobs[1]?.failingStep, null);
});

test('only passing jobs make a passed run', () => {
  const r = ciRunResult(payload, { jobs: [{ name: 'Build', status: 'passed' }] });
  assert.equal(CiRunResultSchema.safeParse(r).success, true);
  assert.equal(r.outcome, 'passed');
});
