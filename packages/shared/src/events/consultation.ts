import { z } from 'zod';
import {
  ConsultationAskerKind,
  ConsultationEndReason,
  ConsultationLimitsSchema,
  ConsultationOutcome,
  ConsultationPart,
  ConsultationRefusalRule,
  ConsultationSubject,
  ConsultationTurnKind,
  ConsultationTurnRole,
} from '../consultations/index.ts';
import { ConsultationKind, RoutingReasonSchema } from '../consultations/routing.ts';
import { defineEvent, Id, IsoDate } from './define.ts';

/** Consultations (appended to the consultation stream; the projection keeps `consultations` and its child tables). */
export const consultationEvents = [
  defineEvent(
    'ConsultationOpened',
    z.object({
      consultationId: Id,
      askerKind: ConsultationAskerKind,
      askerAgentId: Id,
      askerShiftId: Id.optional(),
      answererAgentIds: z.array(Id).min(1).max(10),
      subject: ConsultationSubject,
      question: z.array(ConsultationPart).min(1).max(20),
      limits: z.object({ maxRounds: z.number().int().min(1), deadlineAt: IsoDate }),
      parentId: Id.optional(),
      depth: z.number().int().nonnegative(),
      /** GWP-615: advice (GWP-614), the colleague step of a card question, a file order or a group. */
      kind: ConsultationKind.optional(),
      /** GWP-615: the asking shift's card (the consultation shows on its brief, also when it is about another card). */
      askerCardId: Id.optional(),
      /** GWP-615: the card question this consultation carries (kind `question`). */
      deskItemId: Id.optional(),
      /** GWP-615: `--about-file`. */
      file: z.string().min(1).max(500).optional(),
      /** GWP-615: why each answerer was chosen, aligned with `answererAgentIds`. */
      routing: z.array(RoutingReasonSchema.nullable()).max(10).optional(),
      /** GWP-615: the proposal the opening counts as (a file order: the asker proposes and agrees). */
      proposal: z.record(z.string(), z.unknown()).optional(),
      /** GWP-644: a group an agent asked for waits for Ada's approval until `deadlineAt` (no turn runs before). */
      approval: z.object({ status: z.literal('pending'), deadlineAt: IsoDate }).optional(),
      /** GWP-644: the group this two-party consultation replaces (it was not approved). */
      fallbackOf: Id.optional(),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'ConsultationTurnRecorded',
    z.object({
      consultationId: Id,
      turnId: Id,
      round: z.number().int().nonnegative(),
      authorAgentId: Id,
      role: ConsultationTurnRole,
      kind: ConsultationTurnKind,
      parts: z.array(ConsultationPart).max(20),
      shiftId: Id.optional(),
      /** The status the turn leaves the consultation in (the state machine's result). */
      status: z.enum(['open', 'running', 'awaiting_asker']).optional(),
      roundsUsed: z.number().int().nonnegative().optional(),
      /** GWP-615: a group turn's state after it (the current proposal and who agrees or voted no answer). */
      group: z
        .object({
          proposal: z.record(z.string(), z.unknown()).nullable(),
          agreed: z.array(Id).max(10),
          noAnswer: z.array(Id).max(10),
        })
        .optional(),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'ConsultationDispatched',
    z.object({
      consultationId: Id,
      shiftId: Id,
      agentId: Id,
      /** The workstation the consult shift runs on (the projection creates the shift row, like a question shift's). */
      workstationId: Id.optional(),
      accountKey: z.string().max(200).optional(),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'ConsultationShiftMissed',
    z.object({
      consultationId: Id,
      shiftId: Id,
      roundsUsed: z.number().int().nonnegative(),
      misses: z.number().int().nonnegative(),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'ConsultationRefusalRecorded',
    z.object({
      consultationId: Id,
      shiftId: Id.optional(),
      rule: ConsultationRefusalRule,
      detail: z.string().max(2000),
      at: IsoDate,
    }),
  ),
  defineEvent(
    'ConsultationEnded',
    z.object({
      consultationId: Id,
      outcome: ConsultationOutcome,
      reason: ConsultationEndReason,
      detail: z.string().max(2000).optional(),
      roundsUsed: z.number().int().nonnegative().optional(),
      /** The one who ended it flagged the outcome as something others need (it goes to the ledger). */
      shared: z.boolean().optional(),
      at: IsoDate,
    }),
  ),
  /** The owner's daily report listed these ended consultations (outcomes only); they are not listed again. */
  defineEvent(
    'ConsultationsReported',
    z.object({
      orgId: Id,
      deskItemId: Id,
      consultationIds: z.array(Id).max(500),
      at: IsoDate,
    }),
  ),
  /** GWP-615: a consultation that ended without an answer went on to the next step of the chain (Ada, or the owner). */
  defineEvent(
    'ConsultationEscalated',
    z.object({
      consultationId: Id,
      toStep: z.enum(['ada', 'owner']),
      deskItemId: Id,
      at: IsoDate,
    }),
  ),
  /** GWP-615: the order two agents agreed on was applied as a card dependency (or could not be, with the reason). */
  defineEvent(
    'ConsultationOrderApplied',
    z.object({
      consultationId: Id,
      firstCardId: Id,
      thenCardId: Id,
      applied: z.boolean(),
      reason: z.string().max(500).optional(),
      /** Why it was not applied (GWP-649): a cycle, a closed or landed card, an order that already holds, or refused. */
      code: z.enum(['cycle', 'closed', 'landed', 'already', 'refused']).optional(),
      /** The refs of the cards of the dependency cycle, when `code` is 'cycle'. */
      cycle: z.array(z.string().max(50)).max(50).optional(),
      at: IsoDate,
    }),
  ),
  /** GWP-644: a pending group asks Ada for approval (wakes her once). Only appended when an Ada is active. */
  defineEvent(
    'ConsultationGroupApprovalRequested',
    z.object({
      consultationId: Id,
      askerAgentId: Id,
      participantIds: z.array(Id).min(2).max(10),
      deadlineAt: IsoDate,
      at: IsoDate,
    }),
  ),
  /** GWP-644: Ada approved the group: it runs from now on, with a fresh time window. */
  defineEvent(
    'ConsultationGroupApproved',
    z.object({ consultationId: Id, by: Id, deadlineAt: IsoDate, at: IsoDate }),
  ),
  /** GWP-644: Ada refused the group (it ends with no turn). */
  defineEvent(
    'ConsultationGroupRefused',
    z.object({ consultationId: Id, by: Id, reason: z.string().min(1).max(2000), at: IsoDate }),
  ),
  /** GWP-644: no decision in time (or no active Ada): the first colleague is asked alone. */
  defineEvent(
    'ConsultationGroupFellBack',
    z.object({
      consultationId: Id,
      reason: z.literal('group_not_approved'),
      why: z.enum(['timeout', 'no_ada']),
      firstColleagueId: Id,
      fallbackConsultationId: Id.nullable(),
      refused: z.string().max(2000).optional(),
      at: IsoDate,
    }),
  ),
  /** GWP-644: an approve or refuse after the first decision: logged, nothing changed. */
  defineEvent(
    'ConsultationGroupDecisionIgnored',
    z.object({
      consultationId: Id,
      by: Id,
      attempted: z.enum(['approve', 'refuse']),
      decidedAs: z.enum(['approved', 'refused', 'fallback']),
      at: IsoDate,
    }),
  ),
  /** An Owner or Admin set the organization's consultation limits (rounds, minutes, depth, reserved slots, open). */
  defineEvent(
    'ConsultationLimitsSet',
    z.object({
      orgId: Id,
      limits: ConsultationLimitsSchema,
      by: Id,
      at: IsoDate,
    }),
  ),
];
