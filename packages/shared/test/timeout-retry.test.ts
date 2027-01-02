import { describe, expect, it } from 'vitest';
import {
  CHECK_TIMEOUT_MAX_MIN,
  CheckEvidenceSchema,
  checkTimeLimitHint,
  IntegrationSuiteSchema,
  timeoutRetryMin,
} from '../src/index.ts';

describe('timeoutRetryMin', () => {
  it('doubles the limit, at most the maximum', () => {
    expect(timeoutRetryMin(2)).toBe(4);
    expect(timeoutRetryMin(3)).toBe(6);
    expect(timeoutRetryMin(5)).toBe(10);
    expect(timeoutRetryMin(10)).toBe(10);
    expect(timeoutRetryMin(CHECK_TIMEOUT_MAX_MIN + 5)).toBe(CHECK_TIMEOUT_MAX_MIN);
  });
});

describe('checkTimeLimitHint', () => {
  it('names the limit field of a check and of a unit suite', () => {
    expect(checkTimeLimitHint('check')).toContain('Tests and settings > Checks');
    expect(checkTimeLimitHint('check')).toContain('Longest run (minutes)');
    expect(checkTimeLimitHint('unit')).toContain('Longest handoff run (minutes)');
  });
});

describe('limits and evidence', () => {
  it('caps a unit handoff limit at the check maximum', () => {
    const base = { name: 'u', repoId: '00000000-0000-4000-8000-000000000000', cmd: ['x'], kind: 'unit' };
    expect(
      IntegrationSuiteSchema.safeParse({ ...base, handoffTimeoutMin: CHECK_TIMEOUT_MAX_MIN }).success,
    ).toBe(true);
    expect(
      IntegrationSuiteSchema.safeParse({ ...base, handoffTimeoutMin: CHECK_TIMEOUT_MAX_MIN + 1 }).success,
    ).toBe(false);
  });

  it('keeps the optional timeout retry record', () => {
    const ev = CheckEvidenceSchema.parse({
      name: 'typecheck',
      command: 'tsc',
      status: 'passed',
      timeoutRetry: { firstLimitMin: 5, retryLimitMin: 10, firstDurationMs: 300_000 },
    });
    expect(ev.timeoutRetry).toEqual({ firstLimitMin: 5, retryLimitMin: 10, firstDurationMs: 300_000 });
    expect(
      CheckEvidenceSchema.parse({ name: 'x', command: 'y', status: 'passed' }).timeoutRetry,
    ).toBeUndefined();
  });
});
