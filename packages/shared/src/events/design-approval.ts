import { z } from 'zod';
import { defineEvent, Id } from './define.ts';

/** Who decided a design: an architect or Ada (an agent), or the owner (a user). */
export const DesignDeciderSchema = z.object({
  role: z.enum(['architect', 'ada', 'owner']),
  agentId: Id.optional(),
  userId: Id.optional(),
  name: z.string().max(200).default(''),
});

const Reasons = z.array(z.string().trim().min(1).max(2000)).max(20);

/** Design approval by another architect, then Ada (`code` version 9, GW2-07 follow-up 2). */
export const designApprovalEvents = [
  /** The design goes to another architect's review; none of the designers may take it. */
  defineEvent(
    'DesignReviewRequested',
    z.object({
      cardId: Id,
      designerAgentIds: z.array(Id).min(1).max(50),
      round: z.number().int().min(1),
      /** True when this hand-off starts a new design episode (the send-back count starts at 0). */
      newEpisode: z.boolean().default(false),
    }),
  ),
  /** A reviewing architect approved the design or sent it back (with at least one reason). */
  defineEvent(
    'DesignApprovalDecided',
    z
      .object({
        cardId: Id,
        decision: z.enum(['approved', 'sent_back']),
        by: DesignDeciderSchema,
        reasons: Reasons.default([]),
        criteriaMissed: z.array(z.string().max(500)).max(60).default([]),
        note: z.string().max(4000).optional(),
        round: z.number().int().min(1),
      })
      .refine((p) => p.decision !== 'sent_back' || p.reasons.length > 0, {
        message: 'a send-back needs at least one reason',
        path: ['reasons'],
      }),
  ),
  /** The design went up the chain: to Ada (second send-back, no second architect, reviewer gone) or to the owner. */
  defineEvent(
    'DesignApprovalEscalated',
    z.object({
      cardId: Id,
      from: z.enum(['architect', 'ada']),
      to: z.enum(['ada', 'owner']),
      reason: z.enum(['second_send_back', 'no_second_architect', 'reviewer_gone', 'ada_escalated']),
      byAgentId: Id.optional(),
      note: z.string().max(4000).optional(),
      reasons: Reasons.default([]),
      /** True when this escalation happens at a design hand-off that starts a new episode. */
      newEpisode: z.boolean().default(false),
      designerAgentIds: z.array(Id).max(50).default([]),
    }),
  ),
] as const;
