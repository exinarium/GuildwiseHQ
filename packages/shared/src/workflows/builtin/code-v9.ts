import { type WorkflowDefinition, WorkflowDefinitionSchema } from '../schema.ts';
import { DESIGN_GATE_STAGE } from './code-v7.ts';
import { codeWorkflowV8 } from './code-v8.ts';

/** Another architect reviews the design before it passes the gate (`code` version 9). */
export const DESIGN_REVIEW_STAGE = 'design_review';

/** The outcome only the server appends: the second send-back of an episode hands the design to Ada at the gate. */
export const DESIGN_REVIEW_TO_ADA = 'to_ada';

/**
 * `code` version 9: version 8 plus one agent stage, the design review, between Investigate & design and the design
 * gate. The server sets `designReview` at the design hand-off only when the involvement switch "Design approval" is
 * "Ada decides" and a second architect can take the review (GW2-07 follow-up 2). Otherwise the stage is skipped (the
 * `skip` outcome) and the card reaches the gate exactly as on v8. Shipped as a new version because built-ins register
 * once per (key, version).
 */
export const codeWorkflowV9: WorkflowDefinition = WorkflowDefinitionSchema.parse({
  ...codeWorkflowV8,
  version: 9,
  stages: codeWorkflowV8.stages.flatMap((s) => {
    if (s.id !== 'investigate') return [s];
    const investigate = {
      ...s,
      outcomes: s.outcomes.map((o) => (o.id === 'handoff' ? { ...o, to: DESIGN_REVIEW_STAGE } : o)),
    };
    const review = {
      id: DESIGN_REVIEW_STAGE,
      label: 'Design review',
      column: 'Design',
      kind: 'agent',
      claimRole: 'architect',
      seniorOnly: true,
      doneCriteria:
        'Another architect read the design report against the card (requirements, acceptance criteria, constraints), the code and earlier decisions, and approved it (on to Build) or sent it back with reasons.',
      when: { field: 'designReview', equals: true },
      outcomes: [
        // The skip path: an inactive stage follows its first applicable success outcome, here to the gate (itself
        // skipped when `designGate` is false).
        {
          id: 'skip',
          label: 'No design review',
          kind: 'success',
          to: DESIGN_GATE_STAGE,
          event: 'StageCompleted',
          when: { field: 'designReview', equals: false },
        },
        {
          id: 'approve',
          label: 'Approve the design',
          kind: 'success',
          to: 'build',
          event: 'StageCompleted',
          data: 'designReview',
          when: { field: 'designReview', equals: true },
        },
        {
          id: 'send_back',
          label: 'Send the design back',
          kind: 'failure',
          to: 'investigate',
          event: 'StageCompleted',
          data: 'designReview',
          rework: true,
        },
        {
          id: DESIGN_REVIEW_TO_ADA,
          label: 'Ada decides the design',
          kind: 'failure',
          to: DESIGN_GATE_STAGE,
          event: 'StageCompleted',
        },
      ],
      worktree: 'reuse',
      // Only a runner whose CLI has `aom design-review` (workstation capability `design-review:1`) takes this stage:
      // the dispatcher checks it, as it checks the read-only design capability.
      maxShiftMinutes: 45,
    };
    return [investigate, review];
  }),
});

/** Outcomes a design reviewer may report (the server appends `to_ada`, and `skip` is the inactive path). */
export const DESIGN_REVIEW_AGENT_OUTCOMES: readonly string[] = ['approve', 'send_back'];
