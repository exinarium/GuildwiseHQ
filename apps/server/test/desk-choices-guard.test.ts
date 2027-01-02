import { describe, expect, it } from 'vitest';
import {
  createDeskChoicesInterceptor,
  missingChoices,
  QUESTION_CHOICES_REQUIRED,
} from '../src/desk/choices-guard.ts';
import type { AppendInput } from '../src/eventstore/types.ts';

// AC "the server refuses to create a waiting decision item without choices" (the creation guard, unit level).

const ID = '00000000-0000-4000-8000-000000000001';
const two = [
  { id: 'o0', label: 'Keep it' },
  { id: 'o1', label: 'Change it' },
];

const question = (extra: Record<string, unknown> = {}): AppendInput =>
  ({
    streamId: `desk-${ID}`,
    event: {
      type: 'QuestionRaised',
      payload: {
        deskItemId: ID,
        askedBy: { kind: 'agent', agentId: ID, role: 'builder' },
        doing: 'building',
        question: 'Which way?',
        options: [],
        blocking: true,
        ...extra,
      },
    },
    actor: { kind: 'agent', id: ID },
    scope: { orgId: ID },
  }) as unknown as AppendInput;

const created = (payload: Record<string, unknown>): AppendInput =>
  ({
    streamId: `desk-${ID}`,
    event: { type: 'DeskItemCreated', payload: { deskItemId: ID, title: 't', options: [], ...payload } },
    actor: { kind: 'system', id: ID },
    scope: { orgId: ID },
  }) as unknown as AppendInput;

describe('desk choices guard', () => {
  it('(a) refuses an agent question without options, with the text that says what to add', () => {
    expect(missingChoices(question())).toBe(QUESTION_CHOICES_REQUIRED);
    expect(QUESTION_CHOICES_REQUIRED).toContain('--recommend');
  });

  it('(b) refuses an agent question with one option', () => {
    expect(missingChoices(question({ options: [two[0]], recommendation: 'o0' }))).toBe(
      QUESTION_CHOICES_REQUIRED,
    );
  });

  it('(c) refuses two options without a recommendation, or one that is not an option', () => {
    expect(missingChoices(question({ options: two }))).toBe(QUESTION_CHOICES_REQUIRED);
    expect(missingChoices(question({ options: two, recommendation: 'o9' }))).toBe(QUESTION_CHOICES_REQUIRED);
  });

  it('(c2) "use your own judgement" and "not needed" do not count as the asker\'s options', () => {
    const universal = [
      { id: 'own_judgement', label: 'Use your own judgement' },
      { id: 'dismiss', label: 'Not needed' },
    ];
    expect(missingChoices(question({ options: universal, recommendation: 'own_judgement' }))).toBe(
      QUESTION_CHOICES_REQUIRED,
    );
    expect(missingChoices(question({ options: [two[0], ...universal], recommendation: 'o0' }))).toBe(
      QUESTION_CHOICES_REQUIRED,
    );
    expect(missingChoices(question({ options: [...two, ...universal], recommendation: 'dismiss' }))).toBe(
      QUESTION_CHOICES_REQUIRED,
    );
    expect(missingChoices(question({ options: [...two, ...universal], recommendation: 'o1' }))).toBeNull();
  });

  it('(d) accepts two options and a recommendation, also a non-blocking one', () => {
    expect(missingChoices(question({ options: two, recommendation: 'o1' }))).toBeNull();
    expect(missingChoices(question({ options: two, recommendation: 'o0', blocking: false }))).toBeNull();
  });

  it('(e) accepts an approval with an unknown subkind (fallback Approve / Reject)', () => {
    expect(missingChoices(created({ kind: 'approval', subkind: 'something_new' }))).toBeNull();
  });

  it('(f) accepts a parked loop with no stored options: the registry gives its choices', () => {
    expect(
      missingChoices(created({ kind: 'escalation', subkind: 'loop_parked', blocking: true })),
    ).toBeNull();
  });

  it('(f2) accepts a workstation hold, whose kind has no standing recommendation', async () => {
    const hold = created({ kind: 'alert', subkind: 'workstation_hold', blocking: false });
    expect(missingChoices(hold)).toBeNull();
    await expect(createDeskChoicesInterceptor()({} as never, [hold])).resolves.toEqual([hold]);
  });

  it('(g) accepts a plain FYI alert and ignores other events', () => {
    expect(missingChoices(created({ kind: 'alert', subkind: 'fyi' }))).toBeNull();
    expect(
      missingChoices({
        streamId: 's',
        event: { type: 'CardCreated', payload: {} },
      } as unknown as AppendInput),
    ).toBeNull();
  });

  it('the interceptor throws choices_required on a refused item and passes the batch through otherwise', async () => {
    const guard = createDeskChoicesInterceptor();
    const ok = [question({ options: two, recommendation: 'o0' })];
    await expect(guard({} as never, ok)).resolves.toBe(ok);
    await expect(guard({} as never, [question()])).rejects.toMatchObject({ code: 'choices_required' });
  });
});
