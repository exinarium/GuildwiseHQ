import { describe, expect, it } from 'vitest';
import {
  ACTION_CLASSES,
  ADA_REPAIR_ACTIONS,
  CommandPayloadSchemas,
  DEVOPS_FOLLOW,
  type DevopsFollowFacts,
  devopsEvents,
  followVerdict,
  isAdaRepairAction,
  OPERATOR_KINDS,
  OPERATOR_ORDER,
  REPAIR_ACTION_NAMES,
  repairGround,
} from '../src/index.ts';

const now = new Date('2026-12-24T03:00:00Z');
const ago = (min: number) => new Date(now.getTime() - min * 60_000);

const facts = (over: Partial<DevopsFollowFacts> = {}): DevopsFollowFacts => ({
  status: 'running',
  lastProgressAt: ago(1),
  createdAt: ago(5),
  runnerConnected: true,
  devopsAvailable: true,
  failedAttempts24h: 0,
  runtimeRefusal: false,
  waitingForApproval: false,
  ...over,
});

describe('repairGround', () => {
  it.each([
    ['available and progressing', facts(), null],
    ['running, no progress just under the threshold', facts({ lastProgressAt: ago(29.9) }), null],
    ['running, no progress exactly at the threshold', facts({ lastProgressAt: ago(30) }), 'stuck'],
    [
      'queued, no progress for 40 min but only 10 min old',
      facts({ status: 'queued', createdAt: ago(10), lastProgressAt: ago(40) }),
      'stuck',
    ],
    ['queued 15 min with the runner connected', facts({ status: 'queued', createdAt: ago(15) }), 'offline'],
    ['queued 14 min', facts({ status: 'queued', createdAt: ago(14) }), null],
    ['no DevOps agent available', facts({ devopsAvailable: false }), 'offline'],
    ['runtime refusal', facts({ runtimeRefusal: true }), 'devops_problem'],
    ['two failures of the job in 24 h', facts({ status: 'failed', failedAttempts24h: 2 }), 'devops_problem'],
    ['one failure', facts({ status: 'failed', failedAttempts24h: 1 }), null],
    [
      'needs approval is never stuck',
      facts({ status: 'needs_approval', waitingForApproval: true, lastProgressAt: ago(600) }),
      null,
    ],
    ['a done request is never stuck', facts({ status: 'done', lastProgressAt: ago(600) }), null],
  ] as const)('%s', (_name, f, expected) => {
    expect(repairGround(f, now)?.ground ?? null).toBe(expected);
  });

  it('a runner that is not connected gives no ground (the owner brings it back)', () => {
    expect(repairGround(facts({ runnerConnected: false, devopsAvailable: false }), now)).toBeNull();
  });

  it('order: offline before devops_problem before stuck', () => {
    const all = facts({ devopsAvailable: false, runtimeRefusal: true, lastProgressAt: ago(90) });
    expect(repairGround(all, now)?.ground).toBe('offline');
    expect(repairGround({ ...all, devopsAvailable: true }, now)?.ground).toBe('devops_problem');
  });

  it('the reason names what was measured', () => {
    expect(repairGround(facts({ lastProgressAt: ago(42) }), now)?.why).toBe('no progress for 42 minutes');
  });
});

describe('followVerdict', () => {
  const v = (over: Partial<DevopsFollowFacts> & { closed?: boolean; conditionCleared?: boolean }) =>
    followVerdict(
      { ...facts(over), closed: over.closed ?? false, conditionCleared: over.conditionCleared ?? false },
      now,
    );

  it('open and progressing, or already closed: nothing (no wake for a state she knows)', () => {
    expect(v({})).toEqual({ do: 'nothing' });
    expect(v({ status: 'failed', closed: true })).toEqual({ do: 'nothing' });
  });
  it('done with the condition cleared: close as fixed', () => {
    expect(v({ status: 'done', conditionCleared: true })).toEqual({ do: 'close', outcome: 'fixed' });
  });
  it('failed or cancelled, or done but not cleared: wake devops_ended', () => {
    expect(v({ status: 'failed', endedAt: ago(2) })).toMatchObject({
      do: 'wake',
      cause: 'devops_ended',
      urgent: true,
    });
    expect(v({ status: 'cancelled', endedAt: ago(2) })).toMatchObject({ cause: 'devops_ended' });
    expect(v({ status: 'done', endedAt: ago(2) })).toMatchObject({ cause: 'devops_ended', urgent: false });
  });
  it('terminal and not closed past the close window: devops_unclosed', () => {
    expect(v({ status: 'failed', endedAt: ago(DEVOPS_FOLLOW.closeWithinMinutes) })).toMatchObject({
      do: 'wake',
      cause: 'devops_unclosed',
    });
  });
  it('a ground wakes her urgently with the ground as the cause', () => {
    expect(v({ lastProgressAt: ago(31) })).toMatchObject({ do: 'wake', cause: 'stuck', urgent: true });
    expect(v({ devopsAvailable: false })).toMatchObject({ cause: 'offline' });
  });
});

describe('the allow-list and the wiring', () => {
  it('Ada may run only the four named repairs, all from the landed registry', () => {
    expect([...ADA_REPAIR_ACTIONS]).toEqual([
      'branch-restore',
      'worktree-reattach',
      'remove-stale-lock',
      'undo',
    ]);
    for (const a of ADA_REPAIR_ACTIONS) expect(REPAIR_ACTION_NAMES).toContain(a);
    expect(isAdaRepairAction('clean-stray-files')).toBe(false);
    expect(isAdaRepairAction('remove-empty-ref')).toBe(false);
    expect(isAdaRepairAction('list')).toBe(false);
  });
  it('the class, the operator kind, the events and the runner command exist', () => {
    expect(ACTION_CLASSES).toContain('devops.ada_repair');
    expect(OPERATOR_KINDS).toContain('devops_follow');
    expect(OPERATOR_ORDER).toContain('devops_follow');
    const names = devopsEvents.map((e) => e.shape.type.value);
    expect(names).toEqual(
      expect.arrayContaining(['DevOpsRequestClosed', 'CeoRepairRequested', 'CeoRepairFinished']),
    );
    expect(
      CommandPayloadSchemas['repair.run'].safeParse({
        repairRef: '00000000-0000-4000-8000-000000000001',
        orgId: '00000000-0000-4000-8000-000000000002',
        action: 'branch-restore',
        params: {},
        card: { ref: 'GWP-1', projectKey: 'GWP', branch: 'b', worktreePath: '/w', remoteUrlNormalized: 'r' },
        by: { kind: 'ceo', agentId: '00000000-0000-4000-8000-000000000003', name: 'Ada' },
        ground: 'stuck',
        why: 'no progress for 31 minutes',
      }).success,
    ).toBe(true);
  });
});
