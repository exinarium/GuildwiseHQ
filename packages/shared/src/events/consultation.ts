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
