import { describe, expect, it } from 'vitest';
import {
  adviceLine,
  byUrgency,
  CeoRpcSchema,
  choiceInWords,
  DESK_CHAT_WORDS,
  type DeskChatItemFacts,
  type DeskChoice,
  type DeskItemDecision,
  deskChatChoiceOf,
  ifYouWaitLine,
  ownerWordChoiceOf,
  parseDeskTurn,
  readbackLine,
  urgencyTier,
  waitingLine,
  whatLine,
  yesNoOf,
} from '../src/index.ts';

const NOW = new Date('2026-12-25T12:00:00Z');
const item = (o: Partial<DeskChatItemFacts> = {}): DeskChatItemFacts => ({
  id: '0192f3a0-0000-7000-8000-0000000000d1',
  kind: 'approval',
  subkind: null,
  title: 'Sign-in page',
  cardRef: 'GWP-123',
  holdAction: 'other',
  holdLabel: 'decide',
  urgent: false,
  pinned: false,
  blocking: false,
  affectedCount: 0,
  openDependents: 0,
  createdAt: '2026-12-23T12:00:00Z',
  decision: null,
  ...o,
});
const choice = (id: string, label: string, effect: DeskChoice['effect']): DeskChoice =>
  ({ id, label, effect, passkey: false, note: 'none' }) as DeskChoice;
const decision = (choices: DeskChoice[], rec?: string, reason = 'covers all criteria'): DeskItemDecision =>
  ({
    choices,
    recommended: rec ? { choiceId: rec, reason, by: 'ada' } : null,
  }) as unknown as DeskItemDecision;

const APPROVAL = decision(
  [
    choice('approved', 'Approve', { via: 'approval', action: 'approve' }),
    choice('send_back', 'Send back', { via: 'approval', action: 'send_back' }),
  ],
  'approved',
);
const QUESTION = decision(
  [
    choice('o1', 'Postgres', { via: 'answer', optionId: 'o1' }),
    choice('o2', 'SQLite', { via: 'answer', optionId: 'o2' }),
    choice('dismiss', 'Not needed any more', { via: 'dismiss' }),
  ],
  'o1',
);

describe('the order of "what needs me?" (AC2: most urgent first)', () => {
  it('puts what blocks a release or the floor first, then what holds a card, then the rest', () => {
    expect(urgencyTier(item({ holdAction: 'approve_release' }))).toBe(0);
    expect(urgencyTier(item({ pinned: true }))).toBe(0);
    expect(urgencyTier(item({ subkind: 'ci_blocked' }))).toBe(0);
    expect(urgencyTier(item({ blocking: true, openDependents: 2 }))).toBe(0);
    expect(urgencyTier(item({ blocking: true }))).toBe(1);
    expect(urgencyTier(item({ subkind: 'approval_step' }))).toBe(1);
    expect(urgencyTier(item())).toBe(2);
  });
  it('within a tier: more affected cards first, then the oldest, then id', () => {
    const a = item({ id: 'a', affectedCount: 1, createdAt: '2026-12-20T00:00:00Z' });
    const b = item({ id: 'b', affectedCount: 3, createdAt: '2026-12-24T00:00:00Z' });
    const c = item({ id: 'c', affectedCount: 1, createdAt: '2026-12-19T00:00:00Z' });
    const d = item({ id: 'd', holdAction: 'approve_release', createdAt: '2026-12-25T00:00:00Z' });
    expect([a, b, c, d].sort(byUrgency).map((x) => x.id)).toEqual(['d', 'b', 'c', 'a']);
  });
});

describe('each line says what it is, what Ada advises and what happens if the owner waits (AC2)', () => {
  it('a design approval', () => {
    const line = waitingLine(
      2,
      item({
        subkind: 'approval_step',
        holdAction: 'approve_design',
        holdLabel: 'approve design',
        decision: APPROVAL,
      }),
      NOW,
      { passkeyOnly: false, deskOnly: false, link: '/desk/x' },
    );
    expect(line).toBe(
      '2. GWP-123 approve design: "Sign-in page". Ada advises: Approve (covers all criteria). If you wait: the build of GWP-123 does not start (waiting 2 days).',
    );
  });
  it('a standing fact is said as a plain sentence, not as advice', () => {
    const decision = {
      choices: [
        {
          id: 'approved',
          label: 'Allow',
          effect: { via: 'resolve', resolution: 'approved' },
          passkey: false,
          note: 'none',
        },
        {
          id: 'rejected',
          label: 'Deny',
          effect: { via: 'resolve', resolution: 'rejected' },
          passkey: false,
          note: 'none',
        },
      ],
      recommended: {
        choiceId: 'rejected',
        reason: 'Nothing runs until you allow it.',
        by: 'rule',
        fact: true,
      },
    } as const;
    const line = adviceLine(decision as never);
    expect(line).toBe(`${DESK_CHAT_WORDS.noAdvice} Nothing runs until you allow it.`);
    expect(line).not.toMatch(/advises/);
  });
  it('no advice, and the passkey and Desk-only tails', () => {
    expect(adviceLine(null)).toBe(DESK_CHAT_WORDS.noAdvice);
    expect(waitingLine(1, item(), NOW, { passkeyOnly: true, deskOnly: false, link: '/desk/x' })).toContain(
      'Needs your passkey: /desk/x',
    );
    expect(waitingLine(1, item(), NOW, { passkeyOnly: false, deskOnly: true, link: '/desk/x' })).toContain(
      'Decide it on the Desk: /desk/x',
    );
  });
  it('what waiting costs, by kind', () => {
    expect(ifYouWaitLine(item({ holdAction: 'merge', openDependents: 2 }), NOW)).toContain(
      'GWP-123 stays unmerged, 2 cards waiting for it stay blocked',
    );
    expect(ifYouWaitLine(item({ subkind: 'requirement_gap', holdAction: 'merge' }), NOW)).toContain(
      'stays open at finish',
    );
    expect(ifYouWaitLine(item({ holdAction: 'approve_release' }), NOW)).toContain(
      'the release does not go out',
    );
    expect(ifYouWaitLine(item({ kind: 'question', blocking: true }), NOW)).toContain('GWP-123 stays parked');
    expect(ifYouWaitLine(item(), NOW)).toContain('nothing else waits on it');
  });
  it('quotes the agent-written title on one line', () => {
    expect(whatLine(item({ title: 'a\nb' }))).toBe('GWP-123 decide: "a b"');
  });
});

describe('yes and no per item, from the choice effect', () => {
  it('approve and send back', () => {
    expect(yesNoOf(APPROVAL)).toEqual({ yes: 'approved', no: 'send_back' });
  });
  it('a question: yes is the recommended option, no is dismiss', () => {
    expect(yesNoOf(QUESTION)).toEqual({ yes: 'o1', no: 'dismiss' });
  });
  it('a question: yes is the advice the owner was shown, not a later one', () => {
    // the list showed o1; the recommendation has since moved: yes still means o1 only
    expect(yesNoOf(QUESTION, 'o1').yes).toBe('o1');
    // the list showed no advice: a plain yes names no option, Ada asks
    expect(yesNoOf(QUESTION, null).yes).toBeNull();
    expect(deskChatChoiceOf(QUESTION, 'yes', null)).toEqual({ choice: null, unclear: true });
    expect(deskChatChoiceOf(QUESTION, 'no', null).choice?.id).toBe('dismiss');
  });
  it('two approving choices: Ada asks', () => {
    const d = decision([
      choice('once', 'Allow once', {
        via: 'resolve',
        resolution: 'approved',
        scope: 'once',
      } as DeskChoice['effect']),
      choice('always', 'Always', {
        via: 'resolve',
        resolution: 'approved',
        scope: 'always',
      } as DeskChoice['effect']),
    ]);
    expect(yesNoOf(d).yes).toBeNull();
    expect(deskChatChoiceOf(d, 'yes')).toEqual({ choice: null, unclear: true });
  });
  it('a choice by id or label', () => {
    expect(deskChatChoiceOf(APPROVAL, 'send_back').choice?.id).toBe('send_back');
    expect(deskChatChoiceOf(APPROVAL, 'Send back').choice?.id).toBe('send_back');
    expect(deskChatChoiceOf(APPROVAL, 'nonsense')).toEqual({ choice: null, unclear: false });
  });
});

describe("mapping to the owner's-word choice", () => {
  it('maps the effects GWP-606 carries and leaves the rest to the Desk', () => {
    expect(ownerWordChoiceOf(choice('a', 'Approve', { via: 'approval', action: 'approve' }))).toEqual({
      choice: 'approve',
    });
    expect(ownerWordChoiceOf(choice('o1', 'Postgres', { via: 'answer', optionId: 'o1' }))).toEqual({
      choice: 'option:o1',
    });
    expect(ownerWordChoiceOf(choice('j', 'Own judgement', { via: 'answer', text: 'go on' }))).toEqual({
      choice: 'answer',
      text: 'go on',
    });
    expect(ownerWordChoiceOf(choice('d', 'Dismiss', { via: 'dismiss' }))).toEqual({ choice: 'dismiss' });
    expect(ownerWordChoiceOf(choice('p', 'Pass', { via: 'qa', action: 'pass' }))).toBeNull();
    expect(ownerWordChoiceOf(choice('b', 'Override', { via: 'budget', action: 'override' }))).toBeNull();
  });
});

describe('the one-line read-back (AC1)', () => {
  const design = item({ subkind: 'approval_step', holdAction: 'approve_design' });
  it('per kind', () => {
    expect(readbackLine(design, APPROVAL.choices[0] as DeskChoice)).toBe('Approved the GWP-123 design.');
    expect(readbackLine(design, APPROVAL.choices[1] as DeskChoice, 'tighten AC3')).toBe(
      'Sent the GWP-123 design back with your note.',
    );
    expect(
      readbackLine(
        item({ subkind: 'requirement_gap' }),
        choice('approved', 'Finish anyway', {
          via: 'resolve',
          resolution: 'approved',
        } as DeskChoice['effect']),
      ),
    ).toBe('Finished GWP-123 anyway.');
    expect(
      readbackLine(
        item({ subkind: 'large_merge', baseBranch: 'development' }),
        choice('approved', 'Merge', { via: 'resolve', resolution: 'approved' } as DeskChoice['effect']),
      ),
    ).toBe('Approved the GWP-123 merge into development.');
    expect(readbackLine(item({ kind: 'question' }), QUESTION.choices[0] as DeskChoice)).toBe(
      'Answered the GWP-123 question: Postgres.',
    );
  });
});

describe('choiceInWords: a yes to the recommended option (narrow)', () => {
  const option = { id: 'o1', label: 'Postgres' };
  it('accepts a plain yes only for the recommended option', () => {
    expect(choiceInWords('2 yes', 'option:o1', { option, recommendedOptionId: 'o1' })).toEqual({ ok: true });
    expect(choiceInWords('2 yes', 'option:o1', { option, recommendedOptionId: 'o2' })).toEqual({
      ok: false,
      code: 'choice_not_in_words',
    });
    expect(choiceInWords('2 yes', 'option:o1', { option })).toEqual({
      ok: false,
      code: 'choice_not_in_words',
    });
  });
  it('a yes and a no together is ambiguous', () => {
    expect(choiceInWords('yes, no', 'option:o1', { option, recommendedOptionId: 'o1' })).toEqual({
      ok: false,
      code: 'ambiguous',
    });
  });
  it('the label still counts as before', () => {
    expect(choiceInWords('postgres', 'option:o1', { option })).toEqual({ ok: true });
  });
});

describe('the desk_chat rpc and the reply block', () => {
  it('parses the four sub-commands', () => {
    expect(CeoRpcSchema.safeParse({ op: 'desk_chat', sub: 'waiting', more: true }).success).toBe(true);
    expect(
      CeoRpcSchema.safeParse({ op: 'desk_chat', sub: 'decide', items: ['#2'], choice: 'yes', words: '2 yes' })
        .success,
    ).toBe(true);
    expect(
      CeoRpcSchema.safeParse({
        op: 'desk_chat',
        sub: 'clarify',
        items: ['GWP-1'],
        question: 'Which?',
        options: ['a'],
      }).success,
    ).toBe(false);
    expect(CeoRpcSchema.safeParse({ op: 'desk_chat', sub: 'other' }).success).toBe(false);
  });
  it('parseDeskTurn reads data.desk and ignores an empty or malformed block', () => {
    const desk = {
      lines: [{ itemId: null, ref: 'GWP-1', outcome: 'decided', line: 'x', link: null }],
      ask: [],
    };
    expect(parseDeskTurn({ desk })).toEqual(desk);
    expect(parseDeskTurn({ desk: { lines: [], ask: [] } })).toBeNull();
    expect(parseDeskTurn({ desk: { lines: [{ outcome: 'bogus' }], ask: [] } })).toBeNull();
    expect(parseDeskTurn({})).toBeNull();
  });
});
