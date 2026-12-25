import { describe, expect, it } from 'vitest';
import { watchChoicesOf, watchLevelOf } from '../src/watch/prompts.ts';

/**
 * The watch on a card's approval step: a design approval (the design gate, `data.design`) is a routine plan approval
 * with Approve / Send back, delivered through decideStepFromWatch; any other approval step approves a card at a commit
 * (merge level) and gets no choices, only Not now.
 */
const step = (data: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-000000000001',
  // the approval step is raised as a question with the Approve / Send back options
  kind: 'question',
  options: [
    { id: 'approve', label: 'Approve' },
    { id: 'send_back', label: 'Send back' },
  ],
  subkind: 'approval_step',
  status: 'open',
  title: 'Approve the design',
  data,
  ...over,
});

describe('approval steps on the watch', () => {
  it('a design approval offers Approve and Send back', () => {
    const row = step({ stageId: 'design_gate', design: { reportPath: 'docs/investigations/x.md' } });
    expect(watchLevelOf(row)).toBe('routine');
    expect(watchChoicesOf(row).map((c) => [c.id, c.label])).toEqual([
      ['approve', 'Approve'],
      ['reject', 'Send back'],
    ]);
  });

  it('an approval step without a design (a card at a commit) is passkey level: no choices, Not now only', () => {
    const row = step({ stageId: 'owner_review' });
    expect(watchLevelOf(row)).toBe('passkey');
    expect(watchChoicesOf(row)).toEqual([]);
  });

  it('a closed design approval offers nothing', () => {
    const row = step({ design: { reportPath: 'x.md' } }, { status: 'resolved' });
    expect(watchChoicesOf(row)).toEqual([]);
  });
});
