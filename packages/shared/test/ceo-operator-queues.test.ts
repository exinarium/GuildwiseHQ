import { describe, expect, it } from 'vitest';
import {
  OPERATOR_KINDS,
  OPERATOR_ORDER,
  operatorGate,
  QUESTION_CLOCK,
  questionClockStep,
} from '../src/ceo/operator.ts';

const T0 = new Date('2026-12-24T03:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const step = (min: number, o: { first?: number; nudged?: boolean; followedUp?: boolean } = {}) =>
  questionClockStep({
    askedAt: T0,
    now: at(min),
    firstActionAt: o.first === undefined ? null : at(o.first),
    nudged: o.nudged ?? false,
    followedUp: o.followedUp ?? false,
  });

describe('the question clock (a first action within 15 minutes, at any hour)', () => {
  it('nudges Ada at 5 minutes, once', () => {
    expect(step(4)).toBe('none');
    expect(step(QUESTION_CLOCK.nudgeMinutes)).toBe('nudge');
    expect(step(7, { nudged: true })).toBe('none');
  });

  it('passes it on at 12 minutes when nothing happened, nudged or not, so the rule holds before 15', () => {
    expect(step(QUESTION_CLOCK.guardMinutes)).toBe('guard');
    expect(step(QUESTION_CLOCK.guardMinutes, { nudged: true })).toBe('guard');
    expect(QUESTION_CLOCK.guardMinutes).toBeLessThan(QUESTION_CLOCK.firstActionMinutes);
  });

  it('does nothing after a first action until the follow-up, which fires once', () => {
    expect(step(13, { first: 6 })).toBe('none');
    expect(step(6 + QUESTION_CLOCK.followUpMinutes, { first: 6, nudged: true })).toBe('follow_up');
    expect(step(6 + QUESTION_CLOCK.followUpMinutes + 5, { first: 6, followedUp: true })).toBe('none');
  });
});

describe('the queues', () => {
  it('every kind has a place in the order, deadline kinds first', () => {
    expect([...OPERATOR_ORDER].sort()).toEqual([...OPERATOR_KINDS].sort());
    expect(OPERATOR_ORDER.slice(0, 2)).toEqual(['question', 'board_still']);
  });

  const input = (
    kind: (typeof OPERATOR_KINDS)[number],
    over: Partial<Parameters<typeof operatorGate>[0]> = {},
  ) => ({
    kind,
    level: 'hands_off' as const,
    switchOf: () => 'ada' as const,
    reservedKey: null,
    reservedDelegated: false,
    hardNever: false,
    classMode: 'decide' as const,
    needsJudgment: true,
    ...over,
  });

  it("each new queue wakes Ada at Hands-off and Check-ins, is reported at Hands-on, and an owner-only one is the owner's", () => {
    for (const kind of [
      'blocked',
      'design_wait',
      'merge_conflict',
      'merge_check',
      'draft_ba',
      'board_still',
    ] as const) {
      expect(operatorGate(input(kind)).do, kind).toBe('wake');
      expect(operatorGate(input(kind, { level: 'check_ins' })).do, kind).toBe('wake');
      expect(operatorGate(input(kind, { level: 'hands_on' })).do, kind).toBe('report');
      expect(operatorGate(input(kind, { hardNever: true })), kind).toEqual({
        do: 'desk',
        why: 'this is always yours',
      });
    }
    // A design whose switch is "Ask me" stays with the owner.
    expect(
      operatorGate(input('design_wait', { switchKind: 'design_approval', switchOf: () => 'owner' as const }))
        .do,
    ).toBe('desk');
  });
});
