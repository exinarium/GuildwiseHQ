import { describe, expect, it } from 'vitest';
import { FORM_MADE_CARD_NOTE, renderShiftPrompt, type ShiftBrief } from '../src/index.ts';

const U = '0192f3a0-0000-7000-8000-000000000001';

const brief = (card: Record<string, unknown> = {}): ShiftBrief =>
  ({
    shift: {
      id: U,
      kind: 'work',
      stage: 'build',
      stageLabel: 'Build',
      doneCriteria: 'Done.',
      outcomes: [],
      maxShiftMinutes: 30,
    },
    agent: { id: U, name: 'Bea', seniority: 'junior' },
    card: {
      id: U,
      ref: 'WEB-1',
      title: 'Leave request #1',
      cardType: 'feature',
      fields: {},
      riskTier: null,
      reworkRound: 0,
      completionAction: null,
      docsNeeded: false,
      dependencies: [],
      ...card,
    },
    project: { id: U, key: 'WEB', name: 'Web', workingBranch: 'main', e2eGlobs: [], architecturalGlobs: [] },
    role: { key: 'builder', name: 'Builder', instructions: '', coreRules: [], skills: [] },
    handoffs: [],
    reviewComments: [],
    thread: [],
    standingOrders: [],
    ledger: [],
  }) as unknown as ShiftBrief;

describe('the shift prompt of a card made by a filled-in form', () => {
  it('carries the one fixed sentence in the header', () => {
    const prompt = renderShiftPrompt(brief({ fromForm: true }));
    expect(prompt).toContain(`- Made by a form: ${FORM_MADE_CARD_NOTE}`);
    expect(prompt.split(FORM_MADE_CARD_NOTE)).toHaveLength(2);
  });

  it('says the answers are not available and to ask the owner', () => {
    expect(FORM_MADE_CARD_NOTE).toMatch(/filled-in form/);
    expect(FORM_MADE_CARD_NOTE).toMatch(/not available to agents/);
    expect(FORM_MADE_CARD_NOTE).toMatch(/ask the owner/);
  });

  it('is left out for a card no form made', () => {
    expect(renderShiftPrompt(brief())).not.toContain(FORM_MADE_CARD_NOTE);
  });
});
