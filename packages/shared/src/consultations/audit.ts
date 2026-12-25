import { z } from 'zod';
import { IsoTime } from '../api/common.ts';
import { ConsultationOutcome, ConsultationPart, ConsultationStatus } from './index.ts';
import { ConsultationKind } from './routing.ts';

/**
 * Consultations in the organization audit log (read side): the search query, the list row, the detail and the owner
 * report entry. Every text is redacted on the server before it reaches one of these shapes; parts keep their kind, so
 * outside text stays marked as untrusted.
 */

export const CONSULTATION_SEARCH_MAX_LIMIT = 100;

export const ConsultationSearchQuerySchema = z.object({
  projectId: z.uuid().optional(),
  /** A card reference such as `GWP-123`: matches the card the consultation is about and the asking card. */
  cardRef: z.string().trim().min(1).max(50).optional(),
  /** The asker or one of the answerers. */
  agentId: z.uuid().optional(),
  q: z.string().trim().min(1).max(200).optional(),
  outcome: z.enum(['answer', 'decision', 'no_answer', 'open']).optional(),
  kind: ConsultationKind.optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(CONSULTATION_SEARCH_MAX_LIMIT).default(25),
});
export type ConsultationSearchQuery = z.infer<typeof ConsultationSearchQuerySchema>;

const PersonRef = z.object({ id: z.string(), name: z.string() });

export const ConsultationSubjectsSchema = z.object({
  projects: z.array(z.object({ id: z.string(), key: z.string() })),
  cards: z.array(z.object({ id: z.string(), ref: z.string() })),
  branch: z.string().nullable(),
  file: z.string().nullable(),
});

export const ConsultationSummaryDtoSchema = z.object({
  id: z.uuid(),
  kind: ConsultationKind,
  status: ConsultationStatus,
  openedAt: IsoTime,
  endedAt: IsoTime.nullable(),
  asker: PersonRef.extend({ kind: z.enum(['ceo', 'agent']) }),
  answerers: z.array(PersonRef.extend({ role: z.string().nullable() })),
  subjects: ConsultationSubjectsSchema,
  /** The question, clipped. */
  question: z.string(),
  outcome: z
    .object({ kind: ConsultationOutcome, reason: z.string().nullable(), summary: z.string() })
    .nullable(),
  sharedEntryIds: z.array(z.uuid()),
  /** A turn carries outside text (shown as untrusted). */
  untrusted: z.boolean(),
});
export type ConsultationSummaryDto = z.infer<typeof ConsultationSummaryDtoSchema>;

export const ConsultationSearchResponseSchema = z.object({
  rows: z.array(ConsultationSummaryDtoSchema),
  next: z.string().nullable(),
});
export type ConsultationSearchResponse = z.infer<typeof ConsultationSearchResponseSchema>;

/** The approval of a group an agent asked for (the shape of `GroupApprovalState` in group.ts). */
export const GroupApprovalStateSchema = z.object({
  status: z.enum(['pending', 'approved', 'refused', 'fallback']),
  requestedAt: z.string(),
  deadlineAt: z.string(),
  decidedAt: z.string().optional(),
  by: z.string().optional(),
  reason: z.string().optional(),
  fallback: z
    .object({
      reason: z.literal('group_not_approved'),
      why: z.enum(['timeout', 'no_ada']),
      consultationId: z.string().nullable(),
      refused: z.string().optional(),
    })
    .optional(),
  ignored: z
    .array(z.object({ by: z.string(), at: z.string(), attempted: z.enum(['approve', 'refuse']) }))
    .optional(),
});

export const ConsultationDetailDtoSchema = ConsultationSummaryDtoSchema.extend({
  /** A group an agent asked for: its approval by Ada (null for every other consultation). */
  approval: GroupApprovalStateSchema.nullable().optional(),
  /** The group this two-party consultation replaced when the group was not approved. */
  fallbackOf: z.string().nullable().optional(),
  questionParts: z.array(ConsultationPart),
  limits: z.object({
    maxRounds: z.number().int(),
    roundsUsed: z.number().int(),
    deadlineAt: IsoTime,
    depth: z.number().int(),
    parentId: z.string().nullable(),
  }),
  routing: z.array(z.object({ agentName: z.string(), text: z.string() })),
  order: z
    .object({ first: z.string(), after: z.string(), applied: z.boolean(), reason: z.string().nullable() })
    .nullable(),
  outcomeDetail: z
    .object({
      kind: ConsultationOutcome,
      reason: z.string().nullable(),
      detail: z.string().nullable(),
      parts: z.array(ConsultationPart),
    })
    .nullable(),
  turns: z.array(
    z.object({
      round: z.number().int(),
      at: IsoTime,
      role: z.enum(['asker', 'answerer']),
      kind: z.string(),
      author: PersonRef,
      parts: z.array(ConsultationPart),
    }),
  ),
  ledger: z.array(z.object({ entryId: z.uuid(), projectKey: z.string().nullable() })),
  /** The caller may record the outcome in the ledger (an Owner or Admin, an ended consultation with an outcome). */
  canShare: z.boolean(),
});
export type ConsultationDetailDto = z.infer<typeof ConsultationDetailDtoSchema>;

export const ConsultationShareResponseSchema = z.object({ entryIds: z.array(z.uuid()) });
export type ConsultationShareResponse = z.infer<typeof ConsultationShareResponseSchema>;

/** One line of the owner's report: the outcome only, never the turns. */
export const ConsultationReportEntrySchema = z.object({
  consultationId: z.uuid(),
  kind: ConsultationKind,
  endedAt: z.string(),
  asker: z.string(),
  answerers: z.array(z.string()),
  subjects: z.array(z.string()),
  question: z.string().max(140),
  outcome: z.object({ kind: ConsultationOutcome, summary: z.string().max(300) }),
  ledgerEntryId: z.uuid().nullable(),
});
export type ConsultationReportEntry = z.infer<typeof ConsultationReportEntrySchema>;

/** Clips a text to one line of at most `n` characters. */
export const clipLine = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
