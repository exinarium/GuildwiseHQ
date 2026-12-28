import { describe, expect, it, vi } from 'vitest';
import {
  buildReport,
  type DoctorProbes,
  evaluateDoctor,
  evaluateDoctorPart,
  PART_RECORD_ID,
  type RecheckPart,
} from '../src/doctor/run.ts';
import { stubProbes } from './doctor-stub.ts';

const recordOf = async (over: Partial<DoctorProbes>, part: RecheckPart) =>
  buildReport([await evaluateDoctorPart(stubProbes(over), part)]).checks[0];

describe('one doctor check alone', () => {
  for (const part of ['ai-sign-in', 'git-host'] as const) {
    it(`${part}: gives the same record as the full run`, async () => {
      const full = buildReport(await evaluateDoctor(stubProbes({}))).checks.find(
        (c) => c.id === PART_RECORD_ID[part],
      );
      expect(full).toBeDefined();
      expect(await recordOf({}, part)).toEqual(full);
    });
  }

  it('git-host scans the configured clones for their remotes, as the full run does', async () => {
    const scanAllRepos = vi.fn(async () => []);
    await recordOf({ scanAllRepos }, 'git-host');
    expect(scanAllRepos).toHaveBeenCalledTimes(1);
  });

  it('ai-sign-in neither loads settings nor scans clones', async () => {
    const scanAllRepos = vi.fn(async () => []);
    await recordOf({ scanAllRepos }, 'ai-sign-in');
    expect(scanAllRepos).not.toHaveBeenCalled();
  });

  it('keeps the time-out: a check that does not answer is waiting', async () => {
    const record = await recordOf(
      { gitConnections: () => new Promise(() => undefined), timeoutScale: 0.0001 },
      'git-host',
    );
    expect(record).toMatchObject({ id: 'git-host-sign-in', state: 'waiting' });
  });
});
