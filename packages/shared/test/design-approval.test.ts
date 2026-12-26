import { describe, expect, it } from 'vitest';
import {
  ApproveStepParamsSchema,
  acceptanceCriteriaLines,
  adaDesignEscalationRefusal,
  afterDesignSendBack,
  cleanReasons,
  DESIGN_SEND_BACK_LIMIT,
  type DesignApprovalDoc,
  DesignApprovalReviewSchema,
  DesignReviewBriefSchema,
  designApprovalRoute,
  designGateMustStayWithAda,
  designReviewBrief,
  designReviewRefusal,
  designSendBackComments,
  startsDesignEpisode,
} from '../src/index.ts';

const doc = (over: Partial<DesignApprovalDoc> = {}): DesignApprovalDoc => ({
  route: 'architect',
  state: 'reviewing',
  designerAgentIds: ['designer'],
  reviewerAgentIds: [],
  sendBacks: 0,
  episodeStartedAt: '2026-12-21T00:00:00.000Z',
  ...over,
});

const data = (over: Record<string, unknown> = {}) => DesignApprovalReviewSchema.parse(over);

describe('design approval route', () => {
  it('keeps the owner gate when the switch is "Ask me"', () => {
    expect(designApprovalRoute({ switchValue: 'owner', doc: null, secondArchitect: true })).toEqual({
      route: 'owner',
    });
  });

  it('goes to another architect when one can take the review', () => {
    expect(designApprovalRoute({ switchValue: 'ada', doc: null, secondArchitect: true }).route).toBe(
      'architect',
    );
  });

  it('goes to Ada, not the designer, when the designer is the only architect', () => {
    expect(designApprovalRoute({ switchValue: 'ada', doc: null, secondArchitect: false })).toEqual({
      route: 'ada',
      reason: 'no_second_architect',
    });
  });

  it('goes to Ada once the episode reached the send-back limit', () => {
    const d = doc({ state: 'sent_back', sendBacks: DESIGN_SEND_BACK_LIMIT });
    expect(designApprovalRoute({ switchValue: 'ada', doc: d, secondArchitect: true })).toEqual({
      route: 'ada',
      reason: 'second_send_back',
    });
  });

  it('brings a design Ada sent back back to Ada', () => {
    const d = doc({
      state: 'sent_back',
      sendBacks: 1,
      lastSendBack: {
        role: 'ada',
        agentId: 'ada',
        name: 'Ada',
        reasons: ['x'],
        criteriaMissed: [],
        at: 'now',
      },
    });
    expect(designApprovalRoute({ switchValue: 'ada', doc: d, secondArchitect: true }).route).toBe('ada');
  });

  it('counts per episode: after an approval the count starts again', () => {
    const d = doc({ state: 'approved', sendBacks: 2 });
    expect(startsDesignEpisode(d)).toBe(true);
    expect(startsDesignEpisode(null)).toBe(true);
    expect(startsDesignEpisode(doc({ state: 'sent_back' }))).toBe(false);
    expect(designApprovalRoute({ switchValue: 'ada', doc: d, secondArchitect: true }).route).toBe(
      'architect',
    );
  });
});

describe('design review refusals', () => {
  it('refuses the designer approving their own design', () => {
    expect(
      designReviewRefusal({ agentId: 'designer', doc: doc(), decision: 'approve', data: data() }),
    ).toMatch(/you wrote this design/);
  });

  it('refuses a send-back without a reason, also one of blanks only', () => {
    for (const reasons of [[], ['   ', '']]) {
      expect(
        designReviewRefusal({ agentId: 'other', doc: doc(), decision: 'send_back', data: data({ reasons }) }),
      ).toMatch(/at least one reason/);
    }
  });

  it('accepts a send-back with a reason', () => {
    expect(
      designReviewRefusal({
        agentId: 'other',
        doc: doc(),
        decision: 'send_back',
        data: data({ reasons: ['Acceptance criterion "X" is not addressed'] }),
      }),
    ).toBeNull();
  });

  it('refuses an approval with a criterion marked missing', () => {
    expect(
      designReviewRefusal({
        agentId: 'other',
        doc: doc(),
        decision: 'approve',
        data: data({ criteria: [{ criterion: 'X works', verdict: 'missing' }] }),
      }),
    ).toMatch(/"X works" missing/);
  });

  it('accepts a consistent approval by another architect', () => {
    expect(
      designReviewRefusal({
        agentId: 'other',
        doc: doc(),
        decision: 'approve',
        data: data({ criteria: [{ criterion: 'X works', verdict: 'addressed' }] }),
      }),
    ).toBeNull();
  });

  it('drops empty reasons', () => {
    expect(cleanReasons([' a ', '', '  '])).toEqual(['a']);
  });
});

describe('send-back counter', () => {
  it('sends the first back to the designer and the second to Ada', () => {
    expect(afterDesignSendBack(0)).toBe('designer');
    expect(afterDesignSendBack(1)).toBe('ada');
  });
});

describe('Ada and the owner by involvement level', () => {
  it('lets Ada escalate at check-ins and hands-on, never at hands-off', () => {
    expect(adaDesignEscalationRefusal('check_ins')).toBeNull();
    expect(adaDesignEscalationRefusal('hands_on')).toBeNull();
    expect(adaDesignEscalationRefusal('hands_off')).toMatch(/you decide designs/);
  });

  it('keeps a held design approval with Ada only at hands-off', () => {
    expect(designGateMustStayWithAda({ level: 'hands_off', designGate: true })).toBe(true);
    expect(designGateMustStayWithAda({ level: 'check_ins', designGate: true })).toBe(false);
    expect(designGateMustStayWithAda({ level: 'hands_on', designGate: true })).toBe(false);
    expect(designGateMustStayWithAda({ level: 'hands_off', designGate: false })).toBe(false);
  });

  it('accepts escalate as an approve-step decision', () => {
    expect(
      ApproveStepParamsSchema.parse({ card: 'GWP-1', decision: 'escalate', note: 'needs the owner' })
        .decision,
    ).toBe('escalate');
  });
});

describe('send-back in the next brief', () => {
  it('names the reviewing architect and lists the reasons', () => {
    const r = designSendBackComments({
      role: 'architect',
      agentId: 'a2',
      name: 'Kate',
      reasons: ['Criterion X not addressed', ' '],
      note: 'see section 4',
      criteriaMissed: [],
      at: 'now',
    });
    expect(r.reviewer).toBe('Kate (design review)');
    expect(r.comments).toBe('- Criterion X not addressed\n\nsee section 4');
  });

  it('names Ada for her send-back', () => {
    expect(
      designSendBackComments({
        role: 'ada',
        agentId: 'c',
        name: 'Ada',
        reasons: ['r'],
        criteriaMissed: [],
        at: 'x',
      }).reviewer,
    ).toBe('Ada (design approval)');
  });
});

describe('code v9: the design review stage', () => {
  const view = (designReview: boolean, designGate: boolean) => ({
    designReview,
    designGate,
    designNeeded: true,
  });

  it('routes the design hand-off to the review, the gate or Build', async () => {
    const { codeWorkflowV9, resolveOutcome } = await import('../src/index.ts');
    expect(resolveOutcome(codeWorkflowV9, view(true, true), 'investigate', 'handoff').toStage).toBe(
      'design_review',
    );
    expect(resolveOutcome(codeWorkflowV9, view(false, true), 'investigate', 'handoff').toStage).toBe(
      'design_gate',
    );
    expect(resolveOutcome(codeWorkflowV9, view(false, false), 'investigate', 'handoff').toStage).toBe(
      'build',
    );
  });

  it('approve goes to Build, send-back to design as rework, to_ada to the gate', async () => {
    const { codeWorkflowV9, getOutcome, resolveOutcome } = await import('../src/index.ts');
    expect(resolveOutcome(codeWorkflowV9, view(true, true), 'design_review', 'approve').toStage).toBe(
      'build',
    );
    expect(resolveOutcome(codeWorkflowV9, view(true, true), 'design_review', 'send_back').toStage).toBe(
      'investigate',
    );
    expect(getOutcome(codeWorkflowV9, 'design_review', 'send_back')?.rework).toBe(true);
    expect(resolveOutcome(codeWorkflowV9, view(true, true), 'design_review', 'to_ada').toStage).toBe(
      'design_gate',
    );
  });

  it('is the newest code workflow, v8 and v7 keep their stages', async () => {
    const { codeWorkflowV8, codeWorkflowV9, getBuiltinWorkflow } = await import('../src/index.ts');
    expect(getBuiltinWorkflow('code')).toBe(codeWorkflowV9);
    expect(codeWorkflowV8.stages.some((s) => s.id === 'design_review')).toBe(false);
    // The runner's capability is a workstation capability (the dispatcher checks it), not a runtime one.
    expect(codeWorkflowV9.stages.find((s) => s.id === 'design_review')?.requiredCapabilities ?? []).toEqual(
      [],
    );
  });

  it('validates design review outcome data', async () => {
    const { outcomeDataSchema } = await import('../src/index.ts');
    const d = outcomeDataSchema('designReview').parse({ reasons: ['x'] }) as { criteria: unknown[] };
    expect(d.criteria).toEqual([]);
  });
});

describe('design review brief block', () => {
  it('splits the acceptance criteria into one line each, without list markers or check boxes', () => {
    expect(acceptanceCriteriaLines('- [ ] First\n- [x] Second\n\n1. Third\n* Fourth')).toEqual([
      'First',
      'Second',
      'Third',
      'Fourth',
    ]);
    expect(acceptanceCriteriaLines(['- One', 'Two'])).toEqual(['One', 'Two']);
    expect(acceptanceCriteriaLines(null)).toEqual([]);
  });

  it('is round 1 with no earlier send-backs for a fresh review', () => {
    const b = designReviewBrief({ doc: doc(), designerNames: ['Kate'], acceptanceCriteria: '- A' });
    expect(b).toEqual({
      round: 1,
      designerNames: ['Kate'],
      previousSendBacks: [],
      acceptanceCriteria: ['A'],
    });
    expect(DesignReviewBriefSchema.parse(b)).toEqual(b);
  });

  it('is round 2 after one send-back and carries its reasons', () => {
    const b = designReviewBrief({
      doc: doc({
        sendBacks: 1,
        lastSendBack: {
          role: 'architect',
          agentId: 'r1',
          name: 'Alan',
          reasons: ['Criterion X is not addressed', '  '],
          criteriaMissed: [],
          at: '2026-12-21T01:00:00.000Z',
        },
      }),
      designerNames: ['Kate'],
      acceptanceCriteria: undefined,
    });
    expect(b.round).toBe(2);
    expect(b.previousSendBacks).toEqual([
      {
        role: 'architect',
        name: 'Alan',
        reasons: ['Criterion X is not addressed'],
        at: '2026-12-21T01:00:00.000Z',
      },
    ]);
  });

  it('starts over after the gate was passed', () => {
    const b = designReviewBrief({
      doc: doc({ state: 'approved', sendBacks: 2 }),
      designerNames: [],
      acceptanceCriteria: '',
    });
    expect(b.round).toBe(1);
    expect(b.previousSendBacks).toEqual([]);
  });
});

describe('design review prompt commands', () => {
  it('a design review outcome gives aom design-review, the code review keeps aom review', async () => {
    const { commandForOutcome } = await import('../src/index.ts');
    const o = (id: string, data?: string) => ({ id, label: id, kind: 'success', data }) as never;
    expect(commandForOutcome(o('approve', 'designReview'))).toMatch(/^aom design-review approve /);
    expect(commandForOutcome(o('send_back', 'designReview'))).toMatch(
      /^aom design-review send-back --reason /,
    );
    expect(commandForOutcome(o('approve'))).toMatch(/^aom review approve /);
  });
});

describe('design approval DTO', () => {
  it('is null without a design approval, and shows the decider and the last send-back', async () => {
    const { designApprovalDto } = await import('../src/index.ts');
    expect(designApprovalDto(null)).toBeNull();
    const d = designApprovalDto({
      ...doc({ state: 'approved', sendBacks: 1 }),
      decidedBy: { role: 'architect', agentId: 'r1', name: 'Grace', at: '2026-12-22T00:00:00.000Z' },
      lastSendBack: {
        role: 'architect',
        agentId: 'r1',
        name: 'Grace',
        reasons: ['Gap', ' '],
        criteriaMissed: [],
        at: '2026-12-21T00:00:00.000Z',
      },
    });
    expect(d).toEqual({
      route: 'architect',
      state: 'approved',
      sendBacks: 1,
      limit: 2,
      decidedBy: { role: 'architect', name: 'Grace', at: '2026-12-22T00:00:00.000Z', note: null },
      lastSendBack: { role: 'architect', name: 'Grace', reasons: ['Gap'], at: '2026-12-21T00:00:00.000Z' },
    });
  });
});
