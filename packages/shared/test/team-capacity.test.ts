import { describe, expect, it } from 'vitest';
import { type AiSeats, teamCapacity } from '../src/crews/index.ts';
import type { RuntimeInfo } from '../src/protocol/runner.ts';

const NOW = new Date('2026-12-16T10:00:00.000Z');
const FUTURE = '2026-12-16T18:00:00.000Z';
const LATER = '2026-12-17T09:00:00.000Z';
const PAST = '2026-12-16T08:00:00.000Z';

const claude = (accounts: Array<{ key: string; usage: 'ok' | 'limited'; until?: string }>): RuntimeInfo =>
  ({
    id: 'claude-code',
    available: true,
    accounts: accounts.map((a) => ({
      key: a.key,
      main: a.key === 'main',
      source: 'config_dir',
      email: `${a.key}@x.test`,
      plan: 'claude_max',
      login: 'ok',
      usage: a.usage,
      ...(a.until ? { limitedUntil: a.until } : {}),
    })),
  }) as unknown as RuntimeInfo;

const ws = (id: string, runtimes: RuntimeInfo[]) => ({ id, status: 'active', runtimes });
const agent = (workstationId: string | null, runtime = 'claude-code') => ({ workstationId, runtime });
/** Every signed-in account of these tests is on a three-seat plan; the same e-mail on two computers counts once. */
const seatsOf = (workstations: ReadonlyArray<{ runtimes: RuntimeInfo[] }>): AiSeats => {
  const emails = new Set<string>();
  for (const w of workstations)
    for (const r of w.runtimes)
      for (const a of r.accounts ?? []) if (a.login === 'ok') emails.add(a.email ?? a.key);
  return emails.size === 0 ? { state: 'none' } : { state: 'known', seats: 3 * emails.size, label: 'Claude' };
};
const run = (over: Partial<Parameters<typeof teamCapacity>[0]>) => {
  const workstations = over.workstations ?? [ws('w1', [claude([{ key: 'main', usage: 'ok' }])])];
  return teamCapacity({
    seats: seatsOf(workstations),
    workstations,
    agents: Array.from({ length: 6 }, () => agent('w1')),
    runningShifts: 2,
    now: NOW,
    ...over,
  });
};

describe('teamCapacity', () => {
  it('is waiting while the computers load, and none without an AI sign-in', () => {
    expect(run({ seats: { state: 'waiting' } })).toEqual({ state: 'waiting' });
    expect(run({ seats: { state: 'none' } })).toEqual({ state: 'none' });
  });

  it('is unknown when the plan cannot be sized', () => {
    expect(run({ seats: { state: 'unknown' } })).toEqual({ state: 'unknown', agents: 6 });
  });

  it('is known with busy seats counted from running shifts', () => {
    expect(run({})).toEqual({
      state: 'known',
      agents: 6,
      seats: 3,
      busy: 2,
      label: 'Claude',
      partialUntil: null,
    });
  });

  it('caps busy at the seats', () => {
    const c = run({ runningShifts: 9 });
    expect(c.state === 'known' && c.busy).toBe(3);
  });

  it('is limited, with the earliest reset, when every account the team uses is out', () => {
    const workstations = [
      ws('w1', [
        claude([
          { key: 'main', usage: 'limited', until: LATER },
          { key: 'work', usage: 'limited', until: FUTURE },
        ]),
      ]),
    ];
    expect(run({ workstations })).toEqual({ state: 'limited', agents: 6, seats: 6, until: FUTURE });
  });

  it('is limited without a time when no reset is reported', () => {
    const workstations = [ws('w1', [claude([{ key: 'main', usage: 'limited' }])])];
    expect(run({ workstations })).toMatchObject({ state: 'limited', until: null });
  });

  it('is known with a partial reset when only one account is out', () => {
    const workstations = [
      ws('w1', [
        claude([
          { key: 'main', usage: 'limited', until: FUTURE },
          { key: 'work', usage: 'ok' },
        ]),
      ]),
    ];
    expect(run({ workstations })).toMatchObject({ state: 'known', partialUntil: FUTURE });
  });

  it('ignores a limit on a computer the team does not use', () => {
    const workstations = [
      ws('w1', [claude([{ key: 'main', usage: 'ok' }])]),
      ws('w2', [claude([{ key: 'other', usage: 'limited', until: FUTURE }])]),
    ];
    expect(run({ workstations })).toMatchObject({ state: 'known', partialUntil: null });
  });

  it('treats a limit that already reset as not limited', () => {
    const workstations = [ws('w1', [claude([{ key: 'main', usage: 'limited', until: PAST }])])];
    expect(run({ workstations })).toMatchObject({ state: 'known', partialUntil: null });
  });

  it('looks at every account when the team has no agent yet', () => {
    const workstations = [ws('w1', [claude([{ key: 'main', usage: 'limited', until: FUTURE }])])];
    expect(run({ workstations, agents: [] })).toMatchObject({ state: 'limited', agents: 0 });
  });

  it('keeps the seat type honest', () => {
    const seats: AiSeats = { state: 'known', seats: 2, label: 'ChatGPT' };
    expect(run({ seats })).toMatchObject({ seats: 2, label: 'ChatGPT' });
  });
});
