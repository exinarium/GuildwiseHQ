/**
 * The runner command that drafts a project plan (`project.plan`) and its result. The server sends the request; Ada's
 * model runs on the user's computer; the runner answers with a checked plan, a question, or a failure.
 */
import { z } from 'zod';
import { UploadPlanFactsSchema } from '../uploads/plan-facts.ts';
import {
  PLAN_STARTING_POINTS,
  PlanExchangeSchema,
  PlanFactsSchema,
  PlanQuestionSchema,
  ProjectPlanSchema,
} from './plan.ts';

/** Announced by a runner that can draft a project plan. */
export const PROJECT_PLAN_CAPABILITY = 'project-plan:1';
/** Announced by a runner that can also draft a plan for a game from an upload. */
export const PROJECT_PLAN_UPLOAD_CAPABILITY = 'project-plan:2';

/** How long one planning run may take on the runner. The server gives up a little later. */
export const PROJECT_PLAN_TIMEOUT_MS = 4 * 60_000;
export const PROJECT_PLAN_STALE_MS = 6 * 60_000;

export const PlanRunSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sentence'), text: z.string().trim().min(3).max(500) }),
  z.strictObject({
    kind: z.literal('starting_point'),
    point: z.enum(PLAN_STARTING_POINTS),
    text: z.string().trim().max(500).optional(),
  }),
  /** A game from an upload: only the facts code counted, never the files or their text. */
  z.strictObject({
    kind: z.literal('upload'),
    shape: z.enum(['one_app', 'per_game']),
    gameCount: z.number().int().min(1).max(20),
    text: z.string().trim().max(500).optional(),
    facts: UploadPlanFactsSchema,
  }),
]);
export type PlanRunSource = z.infer<typeof PlanRunSourceSchema>;

export const ProjectPlanPayloadSchema = z.strictObject({
  requestId: z.uuid(),
  draftId: z.uuid(),
  attempt: z.number().int().min(1),
  ada: z.strictObject({
    agentId: z.uuid(),
    name: z.string().max(80),
    runtime: z.string().max(40),
    model: z.string().max(120),
  }),
  source: PlanRunSourceSchema,
  exchanges: z.array(PlanExchangeSchema).max(5),
  facts: PlanFactsSchema,
  /** For an upload source only: which upload and game the plan is for. Ids, never shown to the model. */
  uploadRef: z
    .strictObject({ uploadId: z.uuid(), game: z.number().int().min(0).max(19).nullable() })
    .optional(),
});
export type ProjectPlanPayload = z.infer<typeof ProjectPlanPayloadSchema>;

export const ProjectPlanCancelPayloadSchema = z.strictObject({ requestId: z.uuid() });

export const PLAN_FAILURES = [
  'offline',
  'outdated',
  'runtime_unavailable',
  'usage_limit',
  'signed_out',
  'model_error',
  'bad_output',
  'timeout',
  'cancelled',
  'ada_paused',
  'error',
] as const;
export const PlanFailureSchema = z.enum(PLAN_FAILURES);
export type PlanFailure = z.infer<typeof PlanFailureSchema>;

export const ProjectPlanRunResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('plan'), requestId: z.uuid(), plan: ProjectPlanSchema }),
  z.strictObject({ outcome: z.literal('question'), requestId: z.uuid(), question: PlanQuestionSchema }),
  z.strictObject({
    outcome: z.literal('failed'),
    requestId: z.uuid(),
    code: PlanFailureSchema,
    message: z.string().max(400),
  }),
]);
export type ProjectPlanRunResult = z.infer<typeof ProjectPlanRunResultSchema>;

/** The marker Ada writes before her JSON answer. */
export const PLAN_JSON_MARKER = '===PLAN-JSON===';
/** Put in the planning message so a scripted (mock) runtime knows what to answer. */
export const PLAN_MESSAGE_TAG = '<!--project-plan-->';
