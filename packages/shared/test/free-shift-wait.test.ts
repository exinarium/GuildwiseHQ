import { describe, expect, it } from 'vitest';
import {
  BlockedReasonSchema,
  CardDetailResponseSchema,
  DevOpsRequestDtoSchema,
  FREE_SHIFT_WAIT,
  FREE_SHIFT_WAIT_QUESTION_DETAIL,
  freeShiftWaitOf,
  freeShiftWaitSince,
} from '../src/index.ts';

describe('free shift wait wording', () => {
  it('builds the phrase with the time the reader sees', () => {
    expect(FREE_SHIFT_WAIT).toBe('waits for a free shift');
    expect(freeShiftWaitSince('14:05')).toBe('waits for a free shift since 14:05');
    expect(freeShiftWaitSince('14:05 UTC')).toBe('waits for a free shift since 14:05 UTC');
    expect(FREE_SHIFT_WAIT_QUESTION_DETAIL).toBe(
      'The question is with an agent whose workstation is at its shift limit. It starts when a shift is free there.',
    );
  });

  it('keeps only a shift_limit wait with a valid time', () => {
    const since = '2026-12-26T14:05:00.000Z';
    expect(freeShiftWaitOf({ reason: 'shift_limit', since })).toEqual({ reason: 'shift_limit', since });
    expect(freeShiftWaitOf(undefined)).toBeNull();
    expect(freeShiftWaitOf(null)).toBeNull();
    expect(freeShiftWaitOf({})).toBeNull();
    expect(freeShiftWaitOf({ reason: 'other', since })).toBeNull();
    expect(freeShiftWaitOf({ reason: 'shift_limit', since: null })).toBeNull();
    expect(freeShiftWaitOf({ reason: 'shift_limit', since: '' })).toBeNull();
    expect(freeShiftWaitOf({ reason: 'shift_limit', since: 'not a time' })).toBeNull();
  });
});

describe('free shift wait on the wire', () => {
  it('is optional on the blocked reason, the DevOps request and the card blockers', () => {
    expect(BlockedReasonSchema.shape.wait.safeParse(undefined).success).toBe(true);
    expect(DevOpsRequestDtoSchema.shape.wait.safeParse(undefined).success).toBe(true);
    expect(
      DevOpsRequestDtoSchema.shape.wait.safeParse({
        reason: 'shift_limit',
        since: '2026-12-26T14:05:00.000Z',
      }).success,
    ).toBe(true);
    const blocker = CardDetailResponseSchema.shape.blockers.unwrap().element;
    const id = '00000000-0000-4000-8000-000000000001';
    expect(blocker.parse({ deskItemId: id, title: 'Q' })).toEqual({ deskItemId: id, title: 'Q' });
    expect(
      blocker.parse({
        deskItemId: id,
        title: 'Q',
        wait: { reason: 'shift_limit', since: '2026-12-26T14:05:00.000Z' },
      }).wait,
    ).toEqual({ reason: 'shift_limit', since: '2026-12-26T14:05:00.000Z' });
  });
});
