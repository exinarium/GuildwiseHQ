/**
 * The runner command that drafts an app (`app.draft`) and its result. Same path as the project plan: the server sends
 * the request, Ada's model runs on the user's computer, the runner answers with a checked draft, a question or a failure.
 */
import { z } from 'zod';
import { PlanExchangeSchema, PlanQuestionSchema } from '../projects/plan.ts';
import { PlanFailureSchema } from '../projects/plan-run.ts';
import { AppDraftSchema } from './schema.ts';

export const APP_DRAFT_CAPABILITY = 'app-draft:1';
export const APP_DRAFT_TIMEOUT_MS = 4 * 60_000;
export const APP_DRAFT_STALE_MS = 6 * 60_000;
export const APP_DRAFT_JSON_MARKER = '===APP-DRAFT-JSON===';
/** Put in the drafting message so a scripted (mock) runtime knows what to answer. */
export const APP_DRAFT_MESSAGE_TAG = '<!--app-draft-->';

export const AppDraftFactsSchema = z.strictObject({
  workstationId: z.uuid(),
  computerName: z.string().max(120),
  /** The reserved id every form wait points at. */
  formId: z.uuid(),
  project: z.strictObject({ id: z.uuid(), name: z.string().max(200) }),
  members: z.array(z.strictObject({ userId: z.uuid(), name: z.string().max(120) })).max(500),
  workflows: z.array(z.strictObject({ key: z.string().max(130), name: z.string().max(200) })).max(200),
});
export type AppDraftFacts = z.infer<typeof AppDraftFactsSchema>;

export const AppDraftPayloadSchema = z.strictObject({
  requestId: z.uuid(),
  draftId: z.uuid(),
  attempt: z.number().int().min(1),
  ada: z.strictObject({
    agentId: z.uuid(),
    name: z.string().max(80),
    runtime: z.string().max(40),
    model: z.string().max(120),
  }),
  description: z.string().trim().min(3).max(2000),
  tweaks: z.array(z.string().max(500)).max(10),
  exchanges: z.array(PlanExchangeSchema).max(10),
  /** The current draft, so a Tweak changes it instead of starting over. */
  previous: AppDraftSchema.nullable(),
  facts: AppDraftFactsSchema,
});
export type AppDraftPayload = z.infer<typeof AppDraftPayloadSchema>;
export const AppDraftCancelPayloadSchema = z.strictObject({ requestId: z.uuid() });

export const AppDraftRunResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('draft'), requestId: z.uuid(), draft: AppDraftSchema }),
  z.strictObject({ outcome: z.literal('question'), requestId: z.uuid(), question: PlanQuestionSchema }),
  z.strictObject({
    outcome: z.literal('failed'),
    requestId: z.uuid(),
    code: PlanFailureSchema,
    message: z.string().max(400),
  }),
]);
export type AppDraftRunResult = z.infer<typeof AppDraftRunResultSchema>;
