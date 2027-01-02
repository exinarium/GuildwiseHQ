import { z } from 'zod';

/**
 * The way back for a decision that cannot be undone (GW2-07 4.3): when the owner corrects such a decision, the dialog
 * offers the matching compensating action (a revert card, the previous release again, hiring again). Words, shapes.
 */

export const CompensationKind = z.enum(['revert_card', 'previous_release', 'hire_again']);
export type CompensationKind = z.infer<typeof CompensationKind>;

export const COMPENSATION_WORDS = {
  revert_card: 'Ask the team to revert it',
  previous_release: 'Release the previous version again',
  previous_release_test: 'Release the previous version to test again',
  hire_again: 'Hire again',
  already: 'Already done: ',
  wayBack: 'Way back: ',
} as const;

/** What an accepted offer made. */
export const CompensationResultSchema = z.object({
  kind: CompensationKind,
  /** created: made now; already: an earlier accept made it (nothing new); refused: the command said no (nothing made). */
  status: z.enum(['created', 'already', 'refused']),
  message: z.string(),
  card: z.object({ id: z.uuid(), ref: z.string() }).optional(),
  runs: z.array(z.object({ runId: z.uuid(), target: z.string(), status: z.string() })).optional(),
  agent: z.object({ id: z.uuid(), name: z.string() }).optional(),
  /** Where the result shows (the Environments page of the project, for runs). */
  projectKey: z.string().optional(),
  env: z.string().optional(),
});
export type CompensationResult = z.infer<typeof CompensationResultSchema>;

export const CompensationOfferSchema = z.object({
  kind: CompensationKind,
  label: z.string(),
  /** One line: what exactly will be made. */
  detail: z.string(),
  /** Already accepted (from any entry point): the dialog shows it instead of the tick box. */
  taken: CompensationResultSchema.nullable(),
});
export type CompensationOffer = z.infer<typeof CompensationOfferSchema>;

/** `GET /api/ceo/corrections/offer`: which decision. */
export const CorrectionOfferQuerySchema = z
  .object({
    actionId: z.uuid().optional(),
    involvementDecisionId: z.uuid().optional(),
    deskItemId: z.uuid().optional(),
  })
  .refine((v) => v.actionId || v.involvementDecisionId || v.deskItemId, { message: 'say which decision' });
export type CorrectionOfferQuery = z.infer<typeof CorrectionOfferQuerySchema>;
export const CorrectionOfferResponseSchema = z.object({ offer: CompensationOfferSchema.nullable() });
export type CorrectionOfferResponse = z.infer<typeof CorrectionOfferResponseSchema>;
