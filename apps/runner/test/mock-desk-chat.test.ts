import { describe, expect, it } from 'vitest';
import { type AomRun, asksWhatNeedsMe, deskAnswers, deskChatTurn } from '../src/adapters/mock-desk-chat.ts';

/** A fake `aom` that records each call and answers from a script keyed by the verb and item. */
function fakeAom(answer: (args: string[]) => { code?: number; out?: string; err?: string }) {
  const calls: string[][] = [];
  const run: AomRun = (args) => {
    calls.push(args);
    const r = answer(args);
    return { code: r.code ?? 0, out: r.out ?? '', err: r.err ?? '' };
  };
  return { run, calls };
}

const flag = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

describe("the mock CEO's Desk in the owner's chat", () => {
  it('knows "what needs me?" in other words', () => {
    expect(asksWhatNeedsMe('What needs me?')).toBe(true);
    expect(asksWhatNeedsMe("what's waiting for me")).toBe(true);
    expect(asksWhatNeedsMe('what is waiting')).toBe(true);
    expect(asksWhatNeedsMe('how is the floor')).toBe(false);
  });

  it('reads one answer per item from a message that answers several, with the owner words of each part', () => {
    expect(deskAnswers('1 yes, 2 no; 3 send back: tighten AC3\nGWP-130 finish anyway.')).toEqual([
      { item: '1', choice: 'yes', words: '1 yes' },
      { item: '2', choice: 'no', words: '2 no' },
      { item: '3', choice: 'send back', note: 'tighten AC3', words: '3 send back: tighten AC3' },
      { item: 'GWP-130', choice: 'finish anyway', words: 'GWP-130 finish anyway.' },
    ]);
    expect(deskAnswers('#4: Yes please')).toEqual([{ item: '4', choice: 'yes', words: '#4: Yes please' }]);
  });

  it('is not a Desk answer without a list number or a card ref', () => {
    expect(deskAnswers('how are things going')).toEqual([]);
    expect(deskAnswers('100 reasons to wait')).toEqual([]);
    expect(deskChatTurn('how are things going', fakeAom(() => ({})).run)).toBeNull();
  });

  it('"what needs me?" says the list the server gives', () => {
    const { run, calls } = fakeAom(() => ({ out: '1. GWP-1 design waits\n2. GWP-2 merge waits\n' }));
    expect(deskChatTurn('what needs me?', run)).toEqual(['1. GWP-1 design waits\n2. GWP-2 merge waits']);
    expect(calls).toEqual([['ceo', 'desk', 'waiting']]);
  });

  it('decides each named item on its own words and reads back one line per item, also a passkey refusal', () => {
    const { run, calls } = fakeAom((args) => {
      const item = flag(args, 'item');
      if (item === '5')
        return {
          out: JSON.stringify({ status: 'needs_passkey', line: 'GWP-5 needs your passkey: /desk?item=x.' }),
        };
      return { out: JSON.stringify({ status: 'decided', line: `Decided ${item}.` }) };
    });
    expect(deskChatTurn('1 yes, 2 no, 3 send back: tighten AC3, 4 yes, 5 yes', run)).toEqual([
      'Decided 1.',
      'Decided 2.',
      'Decided 3.',
      'Decided 4.',
      'GWP-5 needs your passkey: /desk?item=x.',
    ]);
    expect(calls.map((c) => c[2])).toEqual(['decide', 'decide', 'decide', 'decide', 'decide']);
    expect(calls[2]).toEqual([
      'ceo',
      'desk',
      'decide',
      '--item',
      '3',
      '--choice',
      'send back',
      '--words',
      '3 send back: tighten AC3',
      '--note',
      'tighten AC3',
      '--json',
    ]);
  });

  it('asks once about every unclear answer and decides nothing for those items', () => {
    const { run, calls } = fakeAom((args) => {
      if (args[2] === 'clarify')
        return { out: 'What do you want for 2, 3?\n- yes\n- no\n- leave it waiting' };
      if (flag(args, 'item') === '2') return { out: JSON.stringify({ status: 'unclear', line: 'unclear' }) };
      return { out: JSON.stringify({ status: 'decided', line: 'Decided 1.' }) };
    });
    expect(deskChatTurn('1 yes, 2 maybe, 3', run)).toEqual([
      'Decided 1.',
      'What do you want for 2, 3?\n- yes\n- no\n- leave it waiting',
    ]);
    // Item 3 had no answer at all: never decided. Item 2 was unclear: asked, not decided again.
    expect(calls.filter((c) => c[2] === 'decide').map((c) => flag(c, 'item'))).toEqual(['1', '2']);
    const clarify = calls.filter((c) => c[2] === 'clarify');
    expect(clarify).toHaveLength(1);
    expect(clarify[0]).toEqual([
      'ceo',
      'desk',
      'clarify',
      '--item',
      '2',
      '--item',
      '3',
      '--question',
      'What do you want for 2, 3?',
      '--option',
      'yes',
      '--option',
      'no',
      '--option',
      'leave it waiting',
    ]);
  });

  it('leaves an item waiting when the reply to the question is still unclear', () => {
    const { run, calls } = fakeAom((args) => {
      if (args[2] === 'decide') return { out: JSON.stringify({ status: 'unclear', line: 'unclear' }) };
      if (args[2] === 'clarify')
        return { code: 1, err: 'already_asked: you asked the owner once about GWP-2' };
      return {
        out: JSON.stringify({ status: 'left_waiting', line: 'Left GWP-2 waiting: your answer was unclear.' }),
      };
    });
    expect(deskChatTurn('1 perhaps', run)).toEqual(['Left GWP-2 waiting: your answer was unclear.']);
    expect(calls.at(-1)).toEqual(['ceo', 'desk', 'leave', '--item', '1', '--why', 'unclear', '--json']);
  });

  it('says why when the server refuses an answer', () => {
    const { run } = fakeAom(() => ({ code: 1, err: 'not_owner_turn: handled in the owner turn only' }));
    expect(deskChatTurn('GWP-9 yes', run)).toEqual([
      'I could not carry out "GWP-9 yes": not_owner_turn: handled in the owner turn only',
    ]);
  });
});
