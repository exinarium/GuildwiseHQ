/** `/api/app-drafts`: the app draft (Describe an app). Nothing is live until "Make it live". */
import { z } from 'zod';
import { AppDraftAnswerSchema, AppDraftQuestionSchema, AppDraftSchema } from '../app-draft/schema.ts';
import { PlanFailureSchema } from '../projects/plan-run.ts';

export const APP_DRAFT_STATES = ['drafting', 'question', 'ready', 'failed', 'live'] as const;
export const AppDraftStateSchema = z.enum(APP_DRAFT_STATES);
export type AppDraftState = z.infer<typeof AppDraftStateSchema>;

const Named = z.object({ id: z.uuid(), name: z.string() });

export const AppDraftDtoSchema = z.object({
  id: z.uuid(),
  version: z.number().int(),
  state: AppDraftStateSchema,
  phase: z.enum(['sent', 'received']).nullable(),
  failure: PlanFailureSchema.nullable(),
  description: z.string(),
  tweaks: z.array(z.string()),
  question: z.string().nullable(),
  project: Named,
  /** Kept while a Tweak redrafts, so a failure never loses it. */
  draft: AppDraftSchema.nullable(),
  answers: z.record(z.string(), AppDraftAnswerSchema),
  open: z.array(AppDraftQuestionSchema),
  choices: z.object({
    members: z.array(z.object({ userId: z.uuid(), name: z.string() })),
    workflows: z.array(z.object({ key: z.string(), name: z.string() })),
    storage: z.array(Named),
  }),
  opened: z.object({ formId: z.uuid().nullable(), journeyId: z.uuid().nullable() }),
  live: z
    .object({
      formId: z.uuid(),
      journeyId: z.uuid(),
      publicUrl: z.string().nullable(),
      /** Filling in the public form starts the journey. */
      startsJourney: z.boolean().optional(),
    })
    .nullable(),
  computer: Named.nullable(),
  computers: z.array(Named),
  offlineSince: z.string().nullable(),
  updatedAt: z.string(),
});
export type AppDraftDto = z.infer<typeof AppDraftDtoSchema>;

export const AppDraftListItemSchema = z.object({
  id: z.uuid(),
  name: z.string().nullable(),
  state: AppDraftStateSchema,
  updatedAt: z.string(),
});
export type AppDraftListItem = z.infer<typeof AppDraftListItemSchema>;

export const StartAppDraftRequestSchema = z.strictObject({
  description: z.string().trim().min(3).max(2000),
  projectId: z.uuid(),
  workstationId: z.uuid().optional(),
});
export type StartAppDraftRequest = z.infer<typeof StartAppDraftRequestSchema>;

export const TweakAppDraftRequestSchema = z.strictObject({
  version: z.number().int(),
  text: z.string().trim().min(1).max(500),
});
export const AnswerAppDraftRequestSchema = z.strictObject({
  version: z.number().int(),
  key: z.string().min(1).max(80),
  answer: AppDraftAnswerSchema,
});
export const OpenAppDraftRequestSchema = z.strictObject({ part: z.enum(['form', 'journey']) });
export const MakeAppLiveRequestSchema = z.strictObject({ version: z.number().int() });
export const AppLiveResponseSchema = z.object({
  formId: z.uuid(),
  journeyId: z.uuid(),
  publicUrl: z.string().nullable(),
  /** Filling in the public form starts the journey (its first step waits for this form). */
  startsJourney: z.boolean().optional(),
});
export type AppLiveResponse = z.infer<typeof AppLiveResponseSchema>;
export const OpenAppDraftResponseSchema = z.object({ id: z.uuid() });
