import { z } from 'zod';

/**
 * Routing of a consultation to the colleague who knows most (docs/investigations/GWP-615-*.md section 4.3), and the time
 * limits of the escalation chain colleague → Ada → owner.
 */

export const ROUTING_CODES = [
  'named',
  'subject_builder',
  'subject_reviewer',
  'subject_architect',
  'subject_tester',
  'subject_ba',
  'previous_holder',
  'senior_of_role',
  'any_of_role',
  'ada',
  'owner_only',
  'nobody',
] as const;
export const RoutingCode = z.enum(ROUTING_CODES);
export type RoutingCode = z.infer<typeof RoutingCode>;

export const RoutingSkipped = z.object({
  agentId: z.uuid(),
  name: z.string().max(200),
  why: z.string().max(200),
});
export type RoutingSkipped = z.infer<typeof RoutingSkipped>;

/** Why a consultation (or a card question) went to this answerer. Only names, refs, branch names and paths. */
export const RoutingReasonSchema = z.object({
  code: RoutingCode,
  text: z.string().max(500),
  subjectCardId: z.uuid().optional(),
  subjectRef: z.string().max(100).optional(),
  file: z.string().max(500).optional(),
  role: z.string().max(100).optional(),
  skipped: z.array(RoutingSkipped).max(5).optional(),
});
export type RoutingReason = z.infer<typeof RoutingReasonSchema>;

/** The kind of a consultation: plain advice (GWP-614), the colleague step of a card question, a file order, a group. */
export const CONSULTATION_KINDS = ['advice', 'question', 'order', 'group'] as const;
export const ConsultationKind = z.enum(CONSULTATION_KINDS);
export type ConsultationKind = z.infer<typeof ConsultationKind>;

/** The time limit of each step of the chain; after it the question goes up a level. */
export const CONSULT_CHAIN = {
  /** A colleague step not taken up by then ends with no answer ("not started"), like QUESTION_STALL_MS. */
  colleagueStartMinutes: 10,
  /** The colleague step's limit (clamped to the organization's maxMinutes). */
  colleagueMinutes: 20,
  /** Ada's approval of a group an agent opened; after it the group falls back to a single consultation. */
  groupApprovalMinutes: 15,
  /** Rounds of a file-order agreement (the turn cap is rounds × participants). */
  orderRounds: 3,
  /** Participants of a group. */
  groupMinParticipants: 2,
  groupMaxParticipants: 5,
} as const;

/** Runtimes that run a consult shift read-only (the runner refuses the others; the server checks the same set). */
export const CONSULT_READ_ONLY_RUNTIMES: ReadonlySet<string> = new Set(['claude-code', 'mock']);

const SKIP_LIMIT = 5;

/** Keeps the first five skipped holders (a reason stays short). */
export const capSkipped = (skipped: readonly RoutingSkipped[]): RoutingSkipped[] =>
  skipped.slice(0, SKIP_LIMIT);

/** One line for the asker: who it went to and why, plus who was skipped. */
export function routingLine(answererName: string, reason: RoutingReason): string {
  const skipped = reason.skipped?.length
    ? ` (skipped: ${reason.skipped.map((s) => `${s.name}, ${s.why}`).join('; ')})`
    : '';
  return `Asked ${answererName}: ${reason.text}${skipped}`;
}
