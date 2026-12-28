import { describe, expect, it } from 'vitest';
import { firstActionWhy } from '../src/ceo/question-clock.ts';
import { adaMissedNote } from '../src/commands/escalation.ts';
import { waiverText } from '../src/commands/finalize.ts';
import { deskDecisionOf } from '../src/desk/choices.ts';

// The texts a person reads name the CEO by the name the organization gave it; Ada is only the default.
describe('texts that name the CEO use the configured name', () => {
  it('the merge waiver of the involvement level', () => {
    expect(waiverText('involvement', 'Cora')).toBe(
      'merged without asking you: your involvement level lets Cora and the team merge reviewed work',
    );
    expect(waiverText('involvement')).toContain('lets Ada and the team');
    expect(waiverText('large', 'Cora')).toBe('merged without manager approval (project setting)');
  });

  it('the note when the CEO missed a question and a colleague was asked', () => {
    const m = { at: '2026-12-28T10:12:00.000Z', colleagueAgentId: 'a1', colleagueName: 'Ivan' };
    expect(adaMissedNote(m, new Date('2026-12-28T10:32:00.000Z'), 'Cora')).toBe(
      'Cora could not take it at 10:12; Ivan was asked at 10:12 and did not answer by 10:32',
    );
    expect(adaMissedNote(m, new Date('2026-12-28T10:32:00.000Z'))).toMatch(/^Ada could not take it/);
  });

  it('the first action of the question clock', () => {
    expect(firstActionWhy('ada:answer', 'Cora')).toBe('Cora acted on the question (answer)');
    expect(firstActionWhy('ada:answer')).toBe('Ada acted on the question (answer)');
    expect(firstActionWhy('answered', 'Cora')).toBe('the question was answered');
  });

  it("the Desk recommendation reason when the CEO's recommendation has none", () => {
    const row = {
      kind: 'approval',
      subkind: 'requirement_gap',
      status: 'open',
      blocking: true,
      options: [],
      data: {},
      ceo_recommendation: { option: null, text: 'Finish anyway' },
    };
    expect(deskDecisionOf({ ...row, ceo_name: 'Cora' })?.recommended?.reason).toBe('Cora recommends this.');
    expect(deskDecisionOf(row)?.recommended?.reason).toBe('Ada recommends this.');
  });
});
