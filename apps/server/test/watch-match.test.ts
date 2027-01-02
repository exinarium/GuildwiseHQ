import type { WatchChoice } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { type MatchPrompt, matchWords, normalise } from '../src/watch/match.ts';

const question = (choices: WatchChoice[], cardRef: string | null = 'GWP-12'): MatchPrompt => ({
  choices,
  cardRef,
  approval: false,
});
const approval: MatchPrompt = {
  choices: [
    { id: 'approve', label: 'Approve', recommended: false },
    { id: 'reject', label: 'Send back', recommended: false },
  ],
  cardRef: 'GWP-12',
  approval: true,
};
const options: WatchChoice[] = [
  { id: 'opt-1', label: 'Use Postgres', recommended: true },
  { id: 'opt-2', label: 'Use SQLite for now', recommended: false },
];

describe('watch matcher (test 9)', () => {
  it('normalises case, punctuation and apostrophes', () => {
    expect(normalise("  Don't!  Do   IT. ")).toBe('dont do it');
  });

  it.each([
    ['yes', 'approve'],
    ['Yeah, go ahead', 'approve'],
    ['okay', 'approve'],
    ['approved', 'approve'],
    ['no', 'reject'],
    ['send it back', 'reject'],
    ["don't", 'reject'],
    ['Approve GWP-12', 'approve'],
  ])('maps %j on an approval to %s', (words, choiceId) => {
    expect(matchWords(words, approval)).toEqual({ kind: 'choice', choiceId });
  });

  it('maps yes on a question to the recommended option', () => {
    expect(matchWords('yes', question(options))).toEqual({ kind: 'choice', choiceId: 'opt-1' });
    expect(matchWords("take Ada's advice", question(options))).toEqual({ kind: 'choice', choiceId: 'opt-1' });
  });

  it('asks back on yes when nothing is recommended and the item is no approval', () => {
    const plain = options.map((o) => ({ ...o, recommended: false }));
    expect(matchWords('yes', question(plain))).toEqual({ kind: 'ask_back', reason: 'no_match' });
  });

  it('maps a no to the single no-label, else asks back', () => {
    const yn: WatchChoice[] = [
      { id: 'a', label: 'Ship it', recommended: false },
      { id: 'b', label: 'No, keep it', recommended: false },
    ];
    expect(matchWords('no', question(yn))).toEqual({ kind: 'choice', choiceId: 'b' });
    expect(matchWords('no', question(options))).toEqual({ kind: 'ask_back', reason: 'no_match' });
  });

  it('asks back on yes and no together', () => {
    expect(matchWords('yes no', approval)).toEqual({ kind: 'ask_back', reason: 'both' });
  });

  it('matches a choice label exactly and by 80 % of its words', () => {
    expect(matchWords('use sqlite for now', question(options))).toEqual({
      kind: 'choice',
      choiceId: 'opt-2',
    });
    expect(matchWords('sqlite for now please use', question(options))).toEqual({
      kind: 'choice',
      choiceId: 'opt-2',
    });
  });

  it('asks back when two labels match', () => {
    const two: WatchChoice[] = [
      { id: 'a', label: 'Postgres', recommended: false },
      { id: 'b', label: 'SQLite', recommended: false },
    ];
    expect(matchWords('postgres or sqlite', question(two))).toEqual({
      kind: 'ask_back',
      reason: 'two_matches',
    });
  });

  it('asks back on another card ref', () => {
    expect(matchWords('yes GWP-99', approval)).toEqual({ kind: 'ask_back', reason: 'other_card' });
    expect(matchWords('yes ABC-12', approval)).toEqual({ kind: 'ask_back', reason: 'other_card' });
  });

  it('asks back on too long and on empty words', () => {
    expect(matchWords('yes '.repeat(40), approval)).toEqual({ kind: 'ask_back', reason: 'too_long' });
    expect(matchWords('   ', approval)).toEqual({ kind: 'ask_back', reason: 'empty' });
    expect(matchWords('?!', approval)).toEqual({ kind: 'ask_back', reason: 'empty' });
  });

  it.each(['not now', 'later', 'Wait.', 'skip it'])('reads %j as Not now', (words) => {
    expect(matchWords(words, approval)).toEqual({ kind: 'not_now' });
  });

  it('asks back on words that match nothing', () => {
    expect(matchWords('the weather is nice', question(options))).toEqual({
      kind: 'ask_back',
      reason: 'no_match',
    });
  });

  it('never reads a yes word inside another word', () => {
    expect(matchWords('yesterday', approval)).toEqual({ kind: 'ask_back', reason: 'no_match' });
    expect(matchWords('nobody', approval)).toEqual({ kind: 'ask_back', reason: 'no_match' });
  });
});
