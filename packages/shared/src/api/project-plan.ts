/** `/api/orgs/:orgId/project-plan`: the plan draft (2.0 B4). Nothing is created until "Start the project". */
import { z } from 'zod';
import { PlanExchangeSchema, PlanSourceSchema, ProjectPlanSchema } from '../projects/plan.ts';
import { PlanFailureSchema } from '../projects/plan-run.ts';

export const PLAN_DRAFT_STATES = ['drafting', 'question', 'ready', 'failed', 'started'] as const;
export const PlanDraftStateSchema = z.enum(PLAN_DRAFT_STATES);
export type PlanDraftState = z.infer<typeof PlanDraftStateSchema>;

export const PlanComputerSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  /** How many shifts the computer runs at once (its shift limit in force); null or absent: not known or no limit. */
  maxShifts: z.number().int().positive().nullable().optional(),
});

/** Who staffs each role of the plan: people already in the organization, and the names of the new hires. */
export const PlanStaffingSchema = z.object({
  roles: z.array(
    z.object({
      roleKey: z.string(),
      count: z.number().int(),
      reuse: z.array(z.object({ agentId: z.uuid(), name: z.string(), everywhere: z.boolean() })),
      hire: z.array(z.string()),
    }),
  ),
});
export type PlanStaffing = z.infer<typeof PlanStaffingSchema>;

export const PlanDraftDtoSchema = z.object({
  id: z.uuid(),
  version: z.number().int(),
  state: PlanDraftStateSchema,
  /** While drafting: the request was sent, then received by the computer. */
  phase: z.enum(['sent', 'received']).nullable(),
  source: PlanSourceSchema,
  exchanges: z.array(PlanExchangeSchema),
  question: z.string().nullable(),
  plan: ProjectPlanSchema.nullable(),
  failure: PlanFailureSchema.nullable(),
  computer: PlanComputerSchema.nullable(),
  /** The user's active computers that serve the organization (Where it runs). */
  computers: z.array(PlanComputerSchema),
  repoOwner: z.string().nullable(),
  offlineSince: z.string().nullable(),
  projectId: z.uuid().nullable(),
  updatedAt: z.string(),
  /** While the plan is ready: who staffs each role. */
  staffing: PlanStaffingSchema.nullable().optional(),
});
export type PlanDraftDto = z.infer<typeof PlanDraftDtoSchema>;

export const StartPlanDraftRequestSchema = z.strictObject({
  source: PlanSourceSchema,
  workstationId: z.uuid().optional(),
});
export type StartPlanDraftRequest = z.infer<typeof StartPlanDraftRequestSchema>;

export const AnswerPlanQuestionRequestSchema = z.strictObject({
  version: z.number().int(),
  answer: z.string().trim().min(1).max(500),
});
export type AnswerPlanQuestionRequest = z.infer<typeof AnswerPlanQuestionRequestSchema>;

export const EditPlanRequestSchema = z.strictObject({ version: z.number().int(), plan: ProjectPlanSchema });
export type EditPlanRequest = z.infer<typeof EditPlanRequestSchema>;

export const RedraftPlanRequestSchema = z.strictObject({
  version: z.number().int(),
  source: PlanSourceSchema,
});
export type RedraftPlanRequest = z.infer<typeof RedraftPlanRequestSchema>;

export const StartFromPlanRequestSchema = z.strictObject({ version: z.number().int() });
export const StartFromPlanResponseSchema = z.object({ projectId: z.uuid(), jobId: z.uuid() });
export type StartFromPlanResponse = z.infer<typeof StartFromPlanResponseSchema>;
