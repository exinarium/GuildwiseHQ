import { describe, expect, it } from 'vitest';
import {
  API_SCOPES,
  classifyWebhookResult,
  dedupeKeyOf,
  isEventPattern,
  matchesTypes,
  nextAttemptDelayMs,
  PUBLIC_EVENT_DATA,
  PUBLIC_EVENT_EXAMPLES,
  PUBLIC_EVENT_FAMILIES,
  PUBLIC_EVENT_TYPES,
  PublicEventSchema,
  publicWebhookBackoffMs,
  shouldAutoDisable,
  toPublicEvent,
} from '../src/index.ts';

const lookup = {
  card: () => ({ ref: 'GWP-1', title: 't', stage: 'build', status: 'queued' }),
  run: () => ({ repoId: 'r', commit: 'abc' }),
  desk: () => ({ level: 'decision', keyMayAct: false }),
};
const base = {
  seq: 5,
  orgId: 'o',
  projectId: 'p',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  actor: { kind: 'system', name: 'system' } as const,
  lookup,
};

describe('public event catalogue', () => {
  it('has a valid, strict example for every type', () => {
    for (const t of PUBLIC_EVENT_TYPES) {
      const ex = PUBLIC_EVENT_EXAMPLES[t];
      expect(PublicEventSchema.safeParse(ex).success, t).toBe(true);
      expect(PUBLIC_EVENT_DATA[t].safeParse(ex.data).success, t).toBe(true);
    }
    for (const s of Object.values(PUBLIC_EVENT_FAMILIES)) expect(API_SCOPES).toContain(s);
  });

  it('maps internal events to thin events and never carries free text of moves or answers', () => {
    const moved = toPublicEvent({
      ...base,
      type: 'CardMovedByManager',
      payload: { cardId: 'c', fromStage: 'a', toStage: 'b', status: 'queued', reason: 'SECRET-REASON' },
    });
    expect(moved?.type).toBe('card.moved');
    expect(JSON.stringify(moved)).not.toContain('SECRET');
    const closed = toPublicEvent({
      ...base,
      type: 'QuestionAnswered',
      payload: { deskItemId: 'd', answer: 'SECRET-ANSWER', answeredBy: { name: 'Sam' } },
    });
    expect(closed?.data).toEqual({ itemId: 'd', resolution: 'answered', by: 'Sam' });
    const ci = toPublicEvent({
      ...base,
      type: 'CiRunFinished',
      payload: { runId: 'r1', outcome: 'failed', jobs: [{ logTail: 'SECRET' }], error: 'SECRET' },
    });
    expect(ci?.data).toEqual({ runId: 'r1', repoId: 'r', commit: 'abc', status: 'failed' });
    expect(toPublicEvent({ ...base, type: 'SomethingElse', payload: {} })).toBeNull();
  });

  it('gives a Desk item opened by two internal events one dedupe key', () => {
    const a = toPublicEvent({
      ...base,
      type: 'QuestionRaised',
      payload: { deskItemId: 'd', question: 'q?' },
    });
    const b = toPublicEvent({
      ...base,
      seq: 6,
      type: 'DeskItemCreated',
      payload: { deskItemId: 'd', kind: 'alert', title: 'x' },
    });
    expect(dedupeKeyOf(a!)).toBe(dedupeKeyOf(b!));
  });

  it('matches types and family wildcards and refuses unknown patterns', () => {
    expect(matchesTypes(['card.*'], 'card.moved')).toBe(true);
    expect(matchesTypes(['card.*'], 'desk.item_opened')).toBe(false);
    expect(matchesTypes(['ci.run_finished'], 'ci.run_finished')).toBe(true);
    expect(isEventPattern('card.*')).toBe(true);
    expect(isEventPattern('nope.*')).toBe(false);
    expect(isEventPattern('ping')).toBe(false);
  });
});

describe('webhook policy', () => {
  it('classifies results', () => {
    for (const s of [408, 429, 500, 503]) expect(classifyWebhookResult({ httpStatus: s })).toBe('retry');
    expect(classifyWebhookResult({ networkError: true })).toBe('retry');
    for (const s of [400, 401, 404, 301]) expect(classifyWebhookResult({ httpStatus: s })).toBe('final');
    expect(classifyWebhookResult({ httpStatus: 410 })).toBe('gone');
    expect(classifyWebhookResult({ httpStatus: 204 })).toBe('ok');
    expect(classifyWebhookResult({ urlRefused: true })).toBe('final');
  });
  it('backs off within 10 percent, honours Retry-After up to an hour, and auto-disables', () => {
    const waits = [1, 2, 3, 4, 5, 6, 7].map((n) => publicWebhookBackoffMs(n, () => 0.5));
    expect(waits).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 43_200_000, 86_400_000]);
    expect(publicWebhookBackoffMs(1, () => 0)).toBe(54_000);
    expect(nextAttemptDelayMs(1, 10 * 3_600_000, () => 0.5)).toBe(3_600_000);
    const now = new Date('2026-01-10T00:00:00Z');
    expect(shouldAutoDisable({ consecutiveFailures: 50, failingSince: null }, now)).toBe(true);
    expect(
      shouldAutoDisable({ consecutiveFailures: 3, failingSince: new Date('2026-01-06T23:00:00Z') }, now),
    ).toBe(true);
    expect(
      shouldAutoDisable({ consecutiveFailures: 3, failingSince: new Date('2026-01-09T00:00:00Z') }, now),
    ).toBe(false);
  });
});
