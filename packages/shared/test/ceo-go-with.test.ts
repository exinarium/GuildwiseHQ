import { describe, expect, it } from 'vitest';
import {
  changeHref,
  chipText,
  clonePolicy,
  DECIDED_FOR_YOU,
  DEFAULT_CEO_NAME,
  DEFAULT_CEO_POLICY,
  type DecidedEntry,
  evaluatePolicy,
  GO_WITH_REASON,
  renderDecidedMarkdown,
  withCeoName,
} from '../src/index.ts';

const P = DEFAULT_CEO_POLICY;
const call = { confidence: 0.9, goWithRecommendations: true };

describe('go with your recommendations (evaluatePolicy)', () => {
  it('waits as before when the switch is off', () => {
    const v = evaluatePolicy(P, 'card.cancel', { confidence: 0.9 });
    expect(v.verdict).toBe('recommend');
    expect(v.lifted).toBeUndefined();
  });

  it('takes the decision when the switch is on and says why', () => {
    const v = evaluatePolicy(P, 'card.cancel', call);
    expect(v).toMatchObject({ verdict: 'allow', reason: GO_WITH_REASON, lifted: 'mode' });
  });

  it('lifts a low confidence', () => {
    const v = evaluatePolicy(P, 'card.release', { ...call, confidence: 0.1 });
    expect(v.verdict).toBe('allow');
  });

  it('never lifts an irreversible action, a kept switch, or an uncited correction', () => {
    expect(evaluatePolicy(P, 'card.cancel', { ...call, irreversible: true }).verdict).toBe('recommend');
    const kept = evaluatePolicy(P, 'card.cancel', { ...call, ownerKeeps: 'card_cancel' });
    expect(kept.verdict).toBe('recommend');
    expect(kept.reason).toContain('card_cancel');
    expect(evaluatePolicy(P, 'card.cancel', { ...call, correctedUncited: 'memory:1' }).verdict).toBe(
      'recommend',
    );
  });

  it('never lifts an owner-reserved item, an untrusted one, a never class or the limit', () => {
    expect(evaluatePolicy(P, 'desk.answer_question', { ...call, reservedKey: 'manual_qa' }).verdict).toBe(
      'recommend',
    );
    expect(evaluatePolicy(P, 'memory.write', { ...call, untrustedOrigin: true }).lifted).toBeUndefined();
    expect(evaluatePolicy(P, 'card.release', { ...call, limitReached: '10 an hour' }).verdict).toBe(
      'recommend',
    );
    const never = clonePolicy(P);
    never.classes['card.cancel'] = { mode: 'never' };
    expect(evaluatePolicy(never, 'card.cancel', call).verdict).not.toBe('allow');
  });

  it('never lifts an owner turn', () => {
    const v = evaluatePolicy(P, 'card.cancel', { ...call, origin: { kind: 'owner' } as never });
    expect(v.lifted).toBeUndefined();
  });
});

const entry = (over: Partial<DecidedEntry> = {}): DecidedEntry => ({
  decisionId: '11111111-1111-4111-8111-111111111111',
  at: '2026-12-20T10:00:00.000Z',
  what: 'Cancelled TOY-4',
  why: 'It was a duplicate',
  basis: 'go_with_recommendations',
  level: 'hands_off',
  reversible: true,
  actionId: null,
  undoable: false,
  undone: false,
  corrected: false,
  subject: { kind: 'card', id: 'c1', label: 'TOY-4', cardRef: 'TOY-4' },
  change: null,
  instead: [],
  ...over,
});

describe('the Decided for you words and links', () => {
  it('names the CEO in the words', () => {
    expect(withCeoName(DECIDED_FOR_YOU.empty, 'Cora')).toBe('Cora decided nothing for you yesterday.');
  });
  it('swaps only the whole word Ada, and keeps the text when no name is given', () => {
    expect(DEFAULT_CEO_NAME).toBe('Ada');
    expect(withCeoName("Ada's note on the Adapter", 'Max')).toBe("Max's note on the Adapter");
    expect(withCeoName('Adaptive Ada', 'Max')).toBe('Adaptive Max');
    expect(withCeoName('Ada decided.', '')).toBe('Ada decided.');
    expect(withCeoName(DECIDED_FOR_YOU.cantUndoLead, 'Max')).toBe(
      "This can't be undone. Tell Max what you would have done, and Max will do that next time.",
    );
  });
  it('has a chip for each basis', () => {
    expect(chipText(entry())).toBe('Go with your recommendations');
    expect(chipText(entry({ basis: 'level' }))).toBe('Your level: hands-off');
    expect(chipText(entry({ basis: 'policy' }))).toBeNull();
  });
  it('names the CEO by the configured name in the chips, Ada by default', () => {
    expect(chipText(entry({ basis: 'switch' }), 'Cora')).toBe('Your switch: Cora decides');
    expect(chipText(entry({ basis: 'handover' }), 'Cora')).toBe('Handed to Cora');
    expect(chipText({ ...entry({ basis: 'handover' }), handedAt: '2026-12-03T10:00:00Z' }, 'Cora')).toBe(
      'Handed to Cora on 3 Dec',
    );
    expect(chipText(entry({ basis: 'switch' }))).toBe('Your switch: Ada decides');
    expect(chipText(entry({ basis: 'handover' }), '  ')).toBe('Handed to Ada');
  });
  it('the correction words name the CEO and need no pronoun', () => {
    expect(withCeoName(DECIDED_FOR_YOU.cantUndoLead, 'Cora')).toBe(
      "This can't be undone. Tell Cora what you would have done; Cora will do that next time.",
    );
    expect(DECIDED_FOR_YOU.cantUndoLead).not.toMatch(/\bshe\b/);
    expect(withCeoName(DECIDED_FOR_YOU.willRemember, 'Cora')).toBe('Cora will remember: ');
  });
  it('the Markdown section puts the configured name in the chips', () => {
    const md = renderDecidedMarkdown(
      { decided: [entry({ basis: 'switch' })], handled: { entries: [], more: 0, moreWhat: '' } },
      'Cora',
    ).join('\n');
    expect(md).toContain('[Your switch: Cora decides]');
    expect(md).not.toContain('Ada');
  });
  it('links to the change', () => {
    expect(
      changeHref({
        subject: null,
        change: { kind: 'commit', cardId: null, cardRef: 'TOY-4', sha: 'abc', url: null },
      }),
    ).toBe('/cards/TOY-4?change=abc');
    expect(
      changeHref({
        subject: null,
        change: { kind: 'pull_request', cardId: null, cardRef: null, sha: null, url: 'javascript:x' },
      }),
    ).toBeNull();
    expect(changeHref(entry())).toBe('/cards/TOY-4');
  });
  it('renders the section, and the empty case', () => {
    const out = renderDecidedMarkdown(
      { decided: [entry()], handled: { entries: [], more: 0, moreWhat: '' } },
      'Cora',
      'https://x.test',
    ).join('\n');
    expect(out).toContain('## Decided for you');
    expect(out).toContain('Cancelled TOY-4 — It was a duplicate');
    expect(out).toContain('Show the change: https://x.test/cards/TOY-4');
    const empty = renderDecidedMarkdown(
      { decided: [], handled: { entries: [], more: 0, moreWhat: '' } },
      'Cora',
    );
    expect(empty.join('\n')).toContain('Cora decided nothing for you yesterday.');
  });
});
