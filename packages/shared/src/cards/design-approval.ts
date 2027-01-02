import { z } from 'zod';

/**
 * Design approval by an architect (GW2-07 switch 1 "Design approval", follow-up 2). When the switch is "Ada decides",
 * another architect than the designer reviews the design first. Two send-backs in one design episode hand the design to
 * Ada; she approves, sends it back or (only at check-ins and hands-on) escalates it to the owner. At hands-off the owner
 * never gets a design approval while Ada can act.
 */

/** Send-backs in one design episode before Ada decides. Fixed: GW2-07 does not make it configurable. */
export const DESIGN_SEND_BACK_LIMIT = 2;

/** The runner capability for the design review verb (`aom design-review`). */
export const DESIGN_REVIEW_CAPABILITY = 'design-review:1';

export const DesignDeciderRole = z.enum(['architect', 'ada', 'owner']);
export type DesignDeciderRole = z.infer<typeof DesignDeciderRole>;

export const DesignApprovalRoute = z.enum(['architect', 'ada', 'owner']);
export type DesignApprovalRoute = z.infer<typeof DesignApprovalRoute>;

export const DesignApprovalState = z.enum(['reviewing', 'sent_back', 'with_ada', 'with_owner', 'approved']);
export type DesignApprovalState = z.infer<typeof DesignApprovalState>;

export const DesignSendBackSchema = z.object({
  role: z.enum(['architect', 'ada']),
  agentId: z.string(),
  name: z.string(),
  reasons: z.array(z.string()).min(1),
  note: z.string().optional(),
  criteriaMissed: z.array(z.string()).default([]),
  at: z.string(),
});
export type DesignSendBack = z.infer<typeof DesignSendBackSchema>;

export const DesignDecidedBySchema = z.object({
  role: DesignDeciderRole,
  agentId: z.string().optional(),
  userId: z.string().optional(),
  name: z.string(),
  at: z.string(),
  note: z.string().optional(),
});
export type DesignDecidedBy = z.infer<typeof DesignDecidedBySchema>;

/** `cards.design_approval`: who has the design now and what happened in this design episode. */
export const DesignApprovalDocSchema = z.object({
  route: DesignApprovalRoute,
  state: DesignApprovalState,
  /** Every architect who handed off a design in this episode: none of them may review it. */
  designerAgentIds: z.array(z.string()).default([]),
  reviewerAgentIds: z.array(z.string()).default([]),
  /** Architect and Ada send-backs in this episode. */
  sendBacks: z.number().int().min(0).default(0),
  lastSendBack: DesignSendBackSchema.optional(),
  decidedBy: DesignDecidedBySchema.optional(),
  episodeStartedAt: z.string(),
});
export type DesignApprovalDoc = z.infer<typeof DesignApprovalDocSchema>;

/** The outcome data of a design review shift (`aom design-review approve|send-back`). */
export const DesignApprovalReviewSchema = z.object({
  reasons: z.array(z.string().trim().max(2000)).max(20).default([]),
  criteria: z
    .array(
      z.object({
        criterion: z.string().trim().min(1).max(500),
        verdict: z.enum(['addressed', 'missing', 'unclear']),
        note: z.string().max(1000).optional(),
      }),
    )
    .max(60)
    .default([]),
  note: z.string().trim().max(2000).optional(),
});
export type DesignApprovalReviewData = z.infer<typeof DesignApprovalReviewSchema>;

/** True when a design hand-off starts a new episode (the first design, or a design after the gate was passed). */
export function startsDesignEpisode(doc: DesignApprovalDoc | null | undefined): boolean {
  return !doc || doc.state === 'approved';
}

/**
 * Who gets a design at hand-off when the gate stops it. With the switch at "Ask me" it is the owner, exactly as
 * before. With "Ada decides": Ada once the episode reached the send-back limit (a design Ada sent back comes back to
 * her) or when no second architect can take the review; otherwise another architect.
 */
export function designApprovalRoute(input: {
  switchValue: 'ada' | 'owner';
  doc: DesignApprovalDoc | null | undefined;
  secondArchitect: boolean;
}): { route: DesignApprovalRoute; reason?: 'second_send_back' | 'no_second_architect' } {
  if (input.switchValue === 'owner') return { route: 'owner' };
  const sendBacks = startsDesignEpisode(input.doc) ? 0 : (input.doc?.sendBacks ?? 0);
  const adaSentBack = !startsDesignEpisode(input.doc) && input.doc?.lastSendBack?.role === 'ada';
  if (sendBacks >= DESIGN_SEND_BACK_LIMIT || adaSentBack) return { route: 'ada', reason: 'second_send_back' };
  if (!input.secondArchitect) return { route: 'ada', reason: 'no_second_architect' };
  return { route: 'architect' };
}

/** The reasons a reviewer gave, trimmed, empty ones dropped. */
export function cleanReasons(reasons: readonly string[] | undefined): string[] {
  return (reasons ?? []).map((r) => r.trim()).filter(Boolean);
}

/**
 * Why the server refuses a design review report, or null when it stands. In order: the designer reviewing their own
 * design, a send-back without a reason, an approval with a criterion marked missing.
 */
export function designReviewRefusal(input: {
  agentId: string;
  doc: DesignApprovalDoc | null | undefined;
  decision: 'approve' | 'send_back';
  data: DesignApprovalReviewData;
}): string | null {
  if (input.doc?.designerAgentIds.includes(input.agentId))
    return 'you wrote this design: another architect reviews it';
  if (input.decision === 'send_back' && cleanReasons(input.data.reasons).length === 0)
    return 'a send-back needs at least one reason (--reason "<what is missing>")';
  if (input.decision === 'approve') {
    const missing = input.data.criteria.find((c) => c.verdict === 'missing');
    if (missing) return `you marked "${missing.criterion}" missing: send the design back`;
  }
  return null;
}

/** Where a send-back takes the design: back to the designer, or to Ada once this send-back reaches the limit. */
export function afterDesignSendBack(sendBacksBefore: number): 'designer' | 'ada' {
  return sendBacksBefore + 1 >= DESIGN_SEND_BACK_LIMIT ? 'ada' : 'designer';
}

export type DesignLevel = 'hands_on' | 'check_ins' | 'hands_off';

/**
 * Ada's escalation of a design to the owner: allowed at check-ins and hands-on, refused at hands-off, where she decides
 * designs herself (GW2-07 switch 1).
 */
export function adaDesignEscalationRefusal(level: DesignLevel): string | null {
  return level === 'hands_off' ? 'At hands-off you decide designs: approve or send back' : null;
}

/**
 * True when a design approval held for Ada must stay with her: at hands-off no release path (deadline, triage pass,
 * recommendation) may put it on the owner's Desk. A paused or unreachable Ada is not covered here: then the owner
 * decides (GW2-07 section 2).
 */
export function designGateMustStayWithAda(input: { level: DesignLevel; designGate: boolean }): boolean {
  return input.designGate && input.level === 'hands_off';
}

/** The `designReview` block of a design review shift's brief. */
export const DesignReviewBriefSchema = z.object({
  /** 1 for the first review of this design episode, 2 after one send-back. */
  round: z.number().int().min(1),
  /** The architects who wrote the design (none of them reviews it). */
  designerNames: z.array(z.string()),
  /** The send-backs earlier in this episode, with their reasons. */
  previousSendBacks: z.array(
    z.object({
      role: z.enum(['architect', 'ada']),
      name: z.string(),
      reasons: z.array(z.string()),
      at: z.string(),
    }),
  ),
  /** The card's acceptance criteria, one per line, for the checklist. */
  acceptanceCriteria: z.array(z.string()),
});
export type DesignReviewBrief = z.infer<typeof DesignReviewBriefSchema>;

/** The acceptance criteria text split into one criterion per line (list markers and check boxes dropped). */
export function acceptanceCriteriaLines(text: string | readonly string[] | null | undefined): string[] {
  const raw = Array.isArray(text) ? text.join('\n') : ((text as string | null | undefined) ?? '');
  return raw
    .split(/\r?\n/)
    .map((l) =>
      l
        .trim()
        .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/^\[[ xX]\]\s*/, '')
        .trim(),
    )
    .filter(Boolean);
}

/** The brief block for the reviewer: the round, who designed it, earlier send-backs and the criteria to check. */
export function designReviewBrief(input: {
  doc: DesignApprovalDoc | null | undefined;
  designerNames: string[];
  acceptanceCriteria: string | readonly string[] | null | undefined;
}): DesignReviewBrief {
  const doc = input.doc;
  const inEpisode = !!doc && !startsDesignEpisode(doc);
  const last = inEpisode ? doc?.lastSendBack : undefined;
  return {
    round: (inEpisode ? (doc?.sendBacks ?? 0) : 0) + 1,
    designerNames: input.designerNames,
    previousSendBacks: last
      ? [{ role: last.role, name: last.name, reasons: cleanReasons(last.reasons), at: last.at }]
      : [],
    acceptanceCriteria: acceptanceCriteriaLines(input.acceptanceCriteria),
  };
}

/** The design approval as the card detail and the approval panel show it: who decided, and the last send-back. */
export const DesignApprovalDtoSchema = z.object({
  route: DesignApprovalRoute,
  state: DesignApprovalState,
  sendBacks: z.number().int(),
  limit: z.number().int(),
  decidedBy: z
    .object({ role: DesignDeciderRole, name: z.string(), at: z.string(), note: z.string().nullable() })
    .nullable(),
  lastSendBack: z
    .object({
      role: z.enum(['architect', 'ada']),
      name: z.string(),
      reasons: z.array(z.string()),
      at: z.string(),
    })
    .nullable(),
});
export type DesignApprovalDto = z.infer<typeof DesignApprovalDtoSchema>;

/** `cards.design_approval` as its DTO; null when the card never had a design approval by an architect or Ada. */
export function designApprovalDto(raw: unknown): DesignApprovalDto | null {
  const doc = DesignApprovalDocSchema.safeParse(raw);
  if (!doc.success) return null;
  const d = doc.data;
  return {
    route: d.route,
    state: d.state,
    sendBacks: d.sendBacks,
    limit: DESIGN_SEND_BACK_LIMIT,
    decidedBy: d.decidedBy
      ? { role: d.decidedBy.role, name: d.decidedBy.name, at: d.decidedBy.at, note: d.decidedBy.note ?? null }
      : null,
    lastSendBack: d.lastSendBack
      ? {
          role: d.lastSendBack.role,
          name: d.lastSendBack.name,
          reasons: cleanReasons(d.lastSendBack.reasons),
          at: d.lastSendBack.at,
        }
      : null,
  };
}

/** The send-back as review comments for the designer's next brief. */
export function designSendBackComments(sb: DesignSendBack): { reviewer: string; comments: string } {
  const reviewer = sb.role === 'ada' ? 'Ada (design approval)' : `${sb.name} (design review)`;
  const lines = cleanReasons(sb.reasons).map((r) => `- ${r}`);
  if (sb.note?.trim()) lines.push('', sb.note.trim());
  return { reviewer, comments: lines.join('\n') };
}
