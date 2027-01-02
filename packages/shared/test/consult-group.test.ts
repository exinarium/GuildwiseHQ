import { describe, expect, it } from 'vitest';
import {
  consensusOf,
  GroupStanceError,
  type GroupState,
  groupTurnCap,
  stepGroupConsultation,
} from '../src/consultations/group.ts';
import { renderConsultShift } from '../src/consultations/index.ts';

const base = (over: Partial<GroupState> = {}): GroupState => ({
  participants: ['a', 'b', 'c'],
  maxRounds: 3,
  roundsUsed: 0,
  proposal: null,
  agreed: [],
  noAnswer: [],
  ...over,
});

describe('group consultation reducer', () => {
  it('turn cap is rounds × participants', () => {
    expect(groupTurnCap(3, 3)).toBe(9);
    expect(groupTurnCap(2, 2)).toBe(4);
    expect(groupTurnCap(0, 0)).toBe(1);
  });

  it('ends with the proposal when every participant agrees', () => {
    let s = base();
    const t1 = stepGroupConsultation(s, 'a', { type: 'propose', kind: 'decision', text: 'A first' });
    expect(t1.status).toBe('open');
    s = { ...s, ...t1 };
    const t2 = stepGroupConsultation(s, 'b', { type: 'agree' });
    expect(t2.status).toBe('open');
    s = { ...s, ...t2 };
    const t3 = stepGroupConsultation(s, 'c', { type: 'agree' });
    expect(t3).toMatchObject({ status: 'ended', outcome: 'decision', reason: 'answered', roundsUsed: 3 });
    expect(t3.proposal?.text).toBe('A first');
  });

  it('a counter-proposal resets the agreement to its proposer', () => {
    let s = base({ participants: ['a', 'b'] });
    s = {
      ...s,
      ...stepGroupConsultation(s, 'a', {
        type: 'propose',
        kind: 'decision',
        text: 'x',
        order: { first: 'GWP-1', after: 'GWP-2' },
      }),
    };
    const t = stepGroupConsultation(s, 'b', {
      type: 'propose',
      kind: 'decision',
      text: 'y',
      order: { first: 'GWP-2', after: 'GWP-1' },
    });
    expect(t).toMatchObject({ status: 'open', agreed: ['b'] });
    expect(t.proposal?.order).toEqual({ first: 'GWP-2', after: 'GWP-1' });
    const t2 = stepGroupConsultation({ ...s, ...t }, 'a', { type: 'agree' });
    expect(t2).toMatchObject({ status: 'ended', outcome: 'decision' });
    expect(t2.proposal?.order?.first).toBe('GWP-2');
  });

  it('ends with no answer when every participant voted no answer', () => {
    let s = base({ participants: ['a', 'b'] });
    s = { ...s, ...stepGroupConsultation(s, 'a', { type: 'no_answer' }) };
    const t = stepGroupConsultation(s, 'b', { type: 'no_answer' });
    expect(t).toMatchObject({ status: 'ended', outcome: 'no_answer', reason: 'no_answer' });
  });

  it('refuses agree without a proposal and a non-participant', () => {
    expect(() => stepGroupConsultation(base(), 'a', { type: 'agree' })).toThrow(GroupStanceError);
    expect(() => stepGroupConsultation(base(), 'z', { type: 'no_answer' })).toThrow(GroupStanceError);
  });

  it('stops at the shared turn cap with the last proposal in the detail', () => {
    const s = base({ participants: ['a', 'b'], maxRounds: 1, roundsUsed: 1 });
    const t = stepGroupConsultation(s, 'b', { type: 'propose', kind: 'answer', text: 'maybe' });
    expect(t).toMatchObject({ status: 'ended', outcome: 'no_answer', reason: 'round_limit' });
    if (t.status === 'ended') expect(t.detail).toContain('maybe');
  });

  it('consensusOf needs the full group', () => {
    expect(
      consensusOf({
        participants: ['a', 'b'],
        proposal: { kind: 'answer', text: 't', by: 'a', turn: 1 },
        agreed: ['a'],
        noAnswer: [],
      }),
    ).toBeNull();
  });
});

describe('the consult shift of a group', () => {
  const shift = {
    id: '00000000-0000-4000-8000-000000000001',
    question: [{ kind: 'text' as const, text: 'Which cache layer?' }],
    turns: [],
    askedBy: 'Ada (ceo)',
    subject: { project: 'GWP' },
    deadlineAt: '2026-12-24T12:00:00.000Z',
    roundsLeft: 2,
    depth: 0,
    maxDepth: 2,
    slots: 1,
  };
  it('names the participants, the turns left, the proposal and how to agree; clarify is not offered', () => {
    const text = renderConsultShift({
      ...shift,
      group: {
        participants: ['Ann', 'Ivan', 'Kim'],
        turnsLeft: 5,
        proposal: '(answer) LRU',
        agreed: ['Ann'],
      },
    });
    expect(text).toContain('group conversation with Ann, Ivan, Kim');
    expect(text).toContain('5 turn(s) left');
    expect(text).toContain('Current proposal: (answer) LRU');
    expect(text).toContain('aom consult agree');
    expect(text).not.toContain('aom consult clarify');
  });
  it('a single consultation keeps its own ending lines', () => {
    const text = renderConsultShift(shift);
    expect(text).toContain('aom consult clarify');
    expect(text).not.toContain('group conversation');
  });
});
