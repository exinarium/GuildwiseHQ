import { describe, expect, it } from 'vitest';
import { BlockedReasonSchema, DomainEventSchema } from '../src/index.ts';
import { U } from './fixtures.ts';

describe('DevOpsRequestWaiting and QuestionWaiting', () => {
  const samples = [
    { type: 'DevOpsRequestWaiting', payload: { requestId: U.c, reason: 'shift_limit' } },
    { type: 'DevOpsRequestWaiting', payload: { requestId: U.c, reason: null } },
    { type: 'QuestionWaiting', payload: { deskItemId: U.c, reason: 'shift_limit' } },
    { type: 'QuestionWaiting', payload: { deskItemId: U.c, reason: null } },
  ];
  it.each(samples)('$type parses and survives a JSON round trip', (e) => {
    const parsed = DomainEventSchema.parse(e);
    expect(DomainEventSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });
  it.each([
    { type: 'DevOpsRequestWaiting', payload: { requestId: U.c, reason: 'busy' } },
    { type: 'QuestionWaiting', payload: { deskItemId: U.c, reason: 'busy' } },
  ])('rejects $type with an unknown reason', (e) => {
    expect(DomainEventSchema.safeParse(e).success).toBe(false);
  });
});

describe('BlockedReasonSchema wait', () => {
  it('takes an optional shift-limit wait', () => {
    const base = { deskItemId: U.a, kind: 'question', title: 'Which port?', others: 0 };
    expect(BlockedReasonSchema.parse(base)).toEqual(base);
    const withWait = { ...base, wait: { reason: 'shift_limit', since: '2026-12-25T14:05:00.000Z' } };
    expect(BlockedReasonSchema.parse(withWait)).toEqual(withWait);
  });
});
