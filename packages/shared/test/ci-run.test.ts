import { describe, expect, it } from 'vitest';
import { CiJobResultSchema, CiRunPayloadSchema, ciRunOutcome, RunCiRequestSchema } from '../src/index.ts';

const payload = (commit: string) => ({
  runId: '0b6c9c3e-6e2b-4a8f-9a6e-1f0f3b2a1c11',
  projectId: '11111111-1111-4111-8111-111111111111',
  projectKey: 'ACME',
  repo: {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'acme/web',
    remoteUrlNormalized: 'github.com/acme/web',
    workingBranch: null,
  },
  commit,
  vault: { vaultId: 'v1', storage: 'git', folder: 'projects/acme' },
  vaultCommit: 'abc1234',
  path: 'ci/acme__web.yml',
  sha256: 'a'.repeat(64),
  grants: [],
});

describe('CI run schemas', () => {
  it('a run is for a full sha only, never a short one or a branch', () => {
    expect(CiRunPayloadSchema.safeParse(payload('a'.repeat(40))).success).toBe(true);
    expect(CiRunPayloadSchema.safeParse(payload('abc1234')).success).toBe(false);
    expect(CiRunPayloadSchema.safeParse(payload('main')).success).toBe(false);
    expect(RunCiRequestSchema.safeParse({ commit: 'abc1234' }).success).toBe(false);
    expect(RunCiRequestSchema.safeParse({}).success).toBe(true);
  });

  it('caps the log tail at 200 lines', () => {
    const job = {
      name: 'test',
      status: 'failed',
      durationMs: 1,
      summary: 'x',
      failingStep: null,
      steps: [],
      logTail: Array.from({ length: 201 }, () => 'l'),
      logPath: null,
      services: [],
      secrets: [],
    };
    expect(CiJobResultSchema.safeParse(job).success).toBe(false);
    expect(CiJobResultSchema.safeParse({ ...job, logTail: ['l'] }).success).toBe(true);
  });
});

describe('ciRunOutcome', () => {
  const s = (...st: Array<'passed' | 'failed' | 'timed_out' | 'error' | 'skipped'>) =>
    st.map((status) => ({ status }));
  it('failed beats error, timed out counts as failed, all passed is passed', () => {
    expect(ciRunOutcome(s('passed', 'passed'))).toBe('passed');
    expect(ciRunOutcome(s('error', 'failed'))).toBe('failed');
    expect(ciRunOutcome(s('passed', 'timed_out'))).toBe('failed');
    expect(ciRunOutcome(s('passed', 'error'))).toBe('error');
    expect(ciRunOutcome(s('error', 'skipped'))).toBe('error');
    expect(ciRunOutcome([])).toBe('error');
  });
});
