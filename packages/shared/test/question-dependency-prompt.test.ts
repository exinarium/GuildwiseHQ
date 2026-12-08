import { describe, expect, it } from 'vitest';
import { ANSWER_COMMAND, ESCALATE_COMMAND, renderQuestionInstructions } from '../src/index.ts';
import { buildBrief, U } from './fixtures.ts';

const question = (level: 'peer' | 'ba') => ({
  deskItemId: U.c,
  level,
  text: 'This card has to wait until TOY-2 has merged. Please park it until then.',
  doing: 'checking the dependency',
  options: [],
  blocking: true,
  askedBy: { name: 'Ada', role: 'builder' },
  trail: [],
  ledgerMatches: [],
});

describe('question shift instructions: a card that waits for another card', () => {
  it('tells the answerer to record the dependency before answering, at every level', () => {
    for (const level of ['peer', 'ba'] as const) {
      const ins = renderQuestionInstructions(buildBrief(), question(level));
      expect(ins).toContain('aom block --on dependency <REF>');
      expect(ins).toMatch(/An answer alone sends the card back to the queue/);
      // the terminal commands are unchanged
      expect(ins).toContain(ANSWER_COMMAND);
      expect(ins).toContain(ESCALATE_COMMAND);
    }
  });
});
