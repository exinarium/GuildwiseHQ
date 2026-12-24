import { describe, expect, it } from 'vitest';
import { ownerOnlyOfQuestion } from '../src/ceo/owner-only.ts';
import { RoutingReasonSchema, routingLine } from '../src/consultations/routing.ts';
import { ConsultReportSchema } from '../src/protocol/ipc.ts';
import { QUESTION_TOPICS } from '../src/questions/index.ts';

describe('ownerOnlyOfQuestion', () => {
  it.each([
    ['Can we raise the monthly budget for the test site?', 'spending'],
    ['Should I put the API key for the mail provider in the config?', 'secrets'],
    ['Who should get permission to merge into main?', 'members'],
    ['Is it fine to deploy to production tonight?', 'production_release'],
    ['May I drop the database of the old tenant?', 'deletion'],
    ["Should Ada's involvement level change?", 'own_rights'],
  ] as const)('%s → %s', (text, category) => {
    expect(ownerOnlyOfQuestion({ text })).toBe(category);
  });

  it('topic owner always makes it owner-only', () => {
    expect(ownerOnlyOfQuestion({ topic: 'owner', text: 'Which way do you want this?' })).toBe('members');
    expect(ownerOnlyOfQuestion({ topic: 'owner', text: 'Pay for the bigger plan?' })).toBe('spending');
    expect(QUESTION_TOPICS).toContain('owner');
  });

  it('options count too', () => {
    expect(ownerOnlyOfQuestion({ text: 'How do we go on?', options: ['wait', 'upgrade our plan'] })).toBe(
      'spending',
    );
  });

  it.each([
    'Which function parses the payload of the webhook?',
    'Should the retry loop spend at most three attempts?',
    'Who goes first, GWP-12 or GWP-14? Both change apps/server/src/db/sql.ts',
    'How does the token bucket in the rate limiter refill?',
  ])('ordinary code question is not owner-only: %s', (text) => {
    expect(ownerOnlyOfQuestion({ topic: 'code', text })).toBeNull();
  });
});

describe('routing reason and consult report', () => {
  it('parses a reason and renders one line with the skipped holders', () => {
    const r = RoutingReasonSchema.parse({
      code: 'subject_builder',
      text: 'Ivan built GWP-12 (branch guildwise/gwp-12-x), which the question is about',
      subjectRef: 'GWP-12',
      skipped: [{ agentId: '00000000-0000-4000-8000-000000000001', name: 'Mia', why: 'offline' }],
    });
    expect(routingLine('Ivan', r)).toBe(
      'Asked Ivan: Ivan built GWP-12 (branch guildwise/gwp-12-x), which the question is about (skipped: Mia, offline)',
    );
  });

  it('the consult report takes agree and an order', () => {
    expect(ConsultReportSchema.parse({ kind: 'consult', op: 'agree', text: 'yes' }).op).toBe('agree');
    expect(
      ConsultReportSchema.parse({
        kind: 'consult',
        op: 'decision',
        text: 'mine first',
        order: { first: 'GWP-1', after: 'GWP-2' },
      }).order,
    ).toEqual({ first: 'GWP-1', after: 'GWP-2' });
  });
});
