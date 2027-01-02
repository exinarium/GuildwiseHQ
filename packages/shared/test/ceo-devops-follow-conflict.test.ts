import { describe, expect, it } from 'vitest';
import { conflictFollowVerdict, DEVOPS_FOLLOW, type DevopsFollowFacts } from '../src/index.ts';

const now = new Date('2026-12-25T03:00:00Z');
const ago = (min: number) => new Date(now.getTime() - min * 60_000);

const facts = (
  over: Partial<DevopsFollowFacts & { closed: boolean; conditionCleared: boolean; applied: boolean }> = {},
) => ({
  status: 'running' as DevopsFollowFacts['status'],
  lastProgressAt: ago(1),
  createdAt: ago(5),
  runnerConnected: true,
  devopsAvailable: true,
  failedAttempts24h: 0,
  runtimeRefusal: false,
  waitingForApproval: false,
  closed: false,
  conditionCleared: true,
  applied: false,
  ...over,
});

describe('conflictFollowVerdict (Hands-off conflict requests)', () => {
  it('closes an applied move as fixed once the card moved on', () => {
    expect(conflictFollowVerdict(facts({ status: 'done', applied: true }), now)).toEqual({
      do: 'close',
      outcome: 'fixed',
    });
  });

  it('waits while the card is still parked on the ended request', () => {
    expect(
      conflictFollowVerdict(facts({ status: 'done', applied: true, conditionCleared: false }), now),
    ).toEqual({ do: 'nothing' });
    expect(conflictFollowVerdict(facts({ status: 'failed', conditionCleared: false }), now)).toEqual({
      do: 'nothing',
    });
  });

  it('treats "Not resolved:" (done, no applied move) and failed as a failed attempt', () => {
    expect(conflictFollowVerdict(facts({ status: 'done', applied: false }), now)).toEqual({
      do: 'close_failed',
    });
    expect(conflictFollowVerdict(facts({ status: 'failed' }), now)).toEqual({ do: 'close_failed' });
  });

  it('closes a cancelled request as not needed with no wake', () => {
    expect(conflictFollowVerdict(facts({ status: 'cancelled' }), now)).toEqual({
      do: 'close',
      outcome: 'not_needed',
    });
  });

  it('does nothing for a closed request or an open one that progresses', () => {
    expect(conflictFollowVerdict(facts({ status: 'done', applied: true, closed: true }), now)).toEqual({
      do: 'nothing',
    });
    expect(conflictFollowVerdict(facts(), now)).toEqual({ do: 'nothing' });
  });

  it('wakes on the existing time limits of her own requests (stuck, offline)', () => {
    const stuck = conflictFollowVerdict(facts({ lastProgressAt: ago(DEVOPS_FOLLOW.stuckMinutes) }), now);
    expect(stuck).toMatchObject({ do: 'wake', cause: 'stuck', urgent: true });
    const offline = conflictFollowVerdict(
      facts({ status: 'queued', createdAt: ago(DEVOPS_FOLLOW.queuedOfflineMinutes) }),
      now,
    );
    expect(offline).toMatchObject({ do: 'wake', cause: 'offline', urgent: true });
    expect(
      conflictFollowVerdict(facts({ lastProgressAt: ago(DEVOPS_FOLLOW.stuckMinutes - 1) }), now),
    ).toEqual({ do: 'nothing' });
  });
});
