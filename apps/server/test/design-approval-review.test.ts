import { DESIGN_GATE_STAGE, type DesignApprovalDoc, DesignApprovalReviewSchema } from '@aom/shared';
import { describe, expect, it } from 'vitest';
import { workflowView } from '../src/commands/cards.ts';
import {
  applyDesignReview,
  designHandoffEvents,
  reviewerGoneEvents,
} from '../src/commands/design-approval.ts';
import type { AppendInput } from '../src/eventstore/types.ts';

const DESIGNER = '00000000-0000-4000-8000-000000000001';
const REVIEWER = '00000000-0000-4000-8000-000000000002';
const CARD = '00000000-0000-4000-8000-0000000000c1';

const mk = (event: AppendInput['event']): AppendInput =>
  ({ streamId: `card-${CARD}`, event, actor: { kind: 'system' }, scope: {} }) as unknown as AppendInput;

function doc(sendBacks = 0): DesignApprovalDoc {
  return {
    route: 'architect',
    state: 'reviewing',
    designerAgentIds: [DESIGNER],
    reviewerAgentIds: [],
    sendBacks,
    episodeStartedAt: '2026-12-22T00:00:00.000Z',
  };
}

const card = (d: DesignApprovalDoc | null) => ({
  id: CARD,
  ref: 'GWP-1',
  org_id: 'o',
  project_id: 'p',
  thread_id: 't',
  stage: 'design_review',
  design_approval: d,
});

function run(opts: {
  agentId?: string;
  outcomeId: string;
  data?: unknown;
  sendBacks?: number;
  startSha?: string | null;
  headSha?: string | null;
}) {
  return applyDesignReview({
    card: card(doc(opts.sendBacks ?? 0)),
    agent: { id: opts.agentId ?? REVIEWER, name: 'Grace' },
    outcomeId: opts.outcomeId,
    data: DesignApprovalReviewSchema.parse(opts.data ?? {}),
    note: '',
    startSha: opts.startSha ?? null,
    headSha: opts.headSha ?? null,
    mk,
  });
}

const types = (r: ReturnType<typeof run>) => (r.ok ? r.events.map((e) => e.event.type) : []);

describe('design review report (code v9)', () => {
  it('refuses the designer approving their own design', () => {
    const r = run({ agentId: DESIGNER, outcomeId: 'approve' });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('you wrote this design') });
  });

  it('refuses a send-back with no reason, or only blank reasons', () => {
    expect(run({ outcomeId: 'send_back' }).ok).toBe(false);
    const blank = run({ outcomeId: 'send_back', data: { reasons: ['   ', ''] } });
    expect(blank).toEqual({ ok: false, error: expect.stringContaining('at least one reason') });
  });

  it('refuses an approval with a criterion marked missing', () => {
    const r = run({
      outcomeId: 'approve',
      data: { criteria: [{ criterion: 'Hands-off test', verdict: 'missing' }] },
    });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('send the design back') });
  });

  it('refuses a review that moved the branch head', () => {
    const r = run({ outcomeId: 'approve', startSha: 'a'.repeat(40), headSha: 'b'.repeat(40) });
    expect(r).toEqual({ ok: false, error: expect.stringContaining('changes nothing') });
  });

  it('refuses the server-only outcomes', () => {
    expect(run({ outcomeId: 'to_ada' }).ok).toBe(false);
    expect(run({ outcomeId: 'skip' }).ok).toBe(false);
  });

  it('an approval moves the card to Build and records the architect as the decider', () => {
    const r = run({ outcomeId: 'approve', data: { note: 'covers every criterion' } });
    expect(r.ok && { to: r.toStage, outcome: r.outcomeId, rework: r.rework }).toEqual({
      to: 'build',
      outcome: 'approve',
      rework: false,
    });
    expect(types(r)).toEqual(['DesignApprovalDecided', 'ThreadMessagePosted', 'InvolvementDecisionTaken']);
    const decided = r.ok ? (r.events[0]!.event.payload as Record<string, any>) : {};
    expect(decided.decision).toBe('approved');
    expect(decided.by).toMatchObject({ role: 'architect', agentId: REVIEWER, name: 'Grace' });
  });

  it('an approval is reported under "Decided for you" at the owner\'s level', () => {
    const r = applyDesignReview({
      card: card(doc()),
      agent: { id: REVIEWER, name: 'Grace' },
      outcomeId: 'approve',
      data: DesignApprovalReviewSchema.parse({ note: 'fits the card' }),
      note: '',
      startSha: null,
      headSha: null,
      mk,
      level: 'check_ins',
    });
    const decision = r.ok ? r.events.find((e) => e.event.type === 'InvolvementDecisionTaken') : undefined;
    expect(decision?.event.payload).toMatchObject({
      section: 'decided',
      matter: 'design_approval',
      basis: 'switch',
      level: 'check_ins',
      what: 'Architect Grace approved the design of GWP-1',
      why: 'fits the card',
      change: { kind: 'design_report', cardId: CARD },
    });
  });

  it('a send-back records no decision for the owner', () => {
    const r = run({ outcomeId: 'send_back', data: { reasons: ['No migration plan'] } });
    expect(types(r)).not.toContain('InvolvementDecisionTaken');
  });

  it('the first send-back goes back to the designer with the reasons on the thread', () => {
    const reason = "Acceptance criterion 'hands-off test' is not addressed";
    const r = run({
      outcomeId: 'send_back',
      data: { reasons: [reason, ' '], criteria: [{ criterion: 'hands-off test', verdict: 'missing' }] },
    });
    expect(r.ok && { to: r.toStage, outcome: r.outcomeId, rework: r.rework }).toEqual({
      to: 'investigate',
      outcome: 'send_back',
      rework: true,
    });
    const decided = r.ok ? (r.events[0]!.event.payload as Record<string, any>) : {};
    expect(decided).toMatchObject({
      decision: 'sent_back',
      reasons: [reason],
      criteriaMissed: ['hands-off test'],
    });
    const thread = r.ok ? (r.events[1]!.event.payload as Record<string, any>) : {};
    expect(JSON.stringify(thread)).toContain(reason);
  });

  it('the second send-back of the episode goes to Ada at the gate, not back to the reviewer', () => {
    const r = run({ outcomeId: 'send_back', sendBacks: 1, data: { reasons: ['Still no rollback plan'] } });
    expect(r.ok && { to: r.toStage, outcome: r.outcomeId, rework: r.rework }).toEqual({
      to: DESIGN_GATE_STAGE,
      outcome: 'to_ada',
      rework: false,
    });
    expect(types(r)).toEqual(['DesignApprovalDecided', 'ThreadMessagePosted', 'DesignApprovalEscalated']);
    const esc = r.ok ? (r.events[2]!.event.payload as Record<string, any>) : {};
    expect(esc).toMatchObject({ from: 'architect', to: 'ada', reason: 'second_send_back' });
  });
});

describe('design hand-off routing events', () => {
  const route = { designerIds: [DESIGNER], newEpisode: true, round: 1 };
  it('an architect route requests the review with the designers excluded', () => {
    const ev = designHandoffEvents(card(null), { ...route, route: 'architect' }, mk);
    expect(ev[0]!.event).toMatchObject({
      type: 'DesignReviewRequested',
      payload: { cardId: CARD, designerAgentIds: [DESIGNER], round: 1, newEpisode: true },
    });
  });
  it('no second architect sends it to Ada', () => {
    const ev = designHandoffEvents(card(null), { ...route, route: 'ada', reason: 'no_second_architect' }, mk);
    expect(ev[0]!.event).toMatchObject({
      type: 'DesignApprovalEscalated',
      payload: { to: 'ada', reason: 'no_second_architect', designerAgentIds: [DESIGNER] },
    });
  });
  it("the owner's route adds no event (today's gate)", () => {
    expect(designHandoffEvents(card(null), { ...route, route: 'owner' }, mk)).toEqual([]);
  });
});

describe('reviewer gone', () => {
  it('hands the queued review to Ada at the gate with the reason recorded', () => {
    const ev = reviewerGoneEvents(card(doc()), mk);
    expect(ev.map((e) => e.event.type)).toEqual([
      'DesignApprovalEscalated',
      'StageCompleted',
      'ThreadMessagePosted',
    ]);
    expect(ev[0]!.event.payload).toMatchObject({ from: 'architect', to: 'ada', reason: 'reviewer_gone' });
    expect(ev[1]!.event.payload).toMatchObject({
      fromStage: 'design_review',
      toStage: DESIGN_GATE_STAGE,
      outcome: 'to_ada',
    });
  });
});

describe('workflowView.designReview', () => {
  it('is true only while another architect reviews the design', () => {
    expect(workflowView(card(doc())).designReview).toBe(true);
    expect(workflowView(card({ ...doc(), state: 'sent_back' })).designReview).toBe(false);
    expect(workflowView(card({ ...doc(), route: 'ada', state: 'with_ada' })).designReview).toBe(false);
    expect(workflowView(card(null)).designReview).toBe(false);
  });
});
