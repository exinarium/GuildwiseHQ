import { z } from 'zod';
import { BootstrapErrorCodeSchema } from './errors.ts';
import { BootstrapJobStateSchema, BootstrapStepKeySchema, BootstrapStepStateSchema } from './steps.ts';

export const BootstrapStepDtoSchema = z.object({
  key: BootstrapStepKeySchema,
  position: z.number().int(),
  state: BootstrapStepStateSchema,
  attempt: z.number().int(),
  title: z.string(),
  subtitle: z.string(),
  mono: z.boolean(),
  notApplicable: z.boolean(),
  /** The drawn callout; only while the step is failed. */
  error: z.object({ code: BootstrapErrorCodeSchema, title: z.string(), body: z.string() }).optional(),
  /** The last failure ever recorded for the step, kept after a retry. */
  lastError: z.object({ code: BootstrapErrorCodeSchema, at: z.string() }).optional(),
  canRetry: z.boolean(),
  canSkip: z.boolean(),
  skipLabel: z.string().optional(),
  note: z.string().optional(),
  needsYou: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('desk'), count: z.number().int() }),
      z.object({ kind: z.literal('computer_offline'), computer: z.string() }),
    ])
    .optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  updatedAt: z.string(),
});
export type BootstrapStepDto = z.infer<typeof BootstrapStepDtoSchema>;

export const BootstrapJobDtoSchema = z.object({
  id: z.uuid(),
  orgId: z.uuid(),
  projectId: z.uuid(),
  projectKey: z.string(),
  projectName: z.string(),
  state: BootstrapJobStateSchema,
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  doneCount: z.number().int(),
  computer: z.string(),
  steps: z.array(BootstrapStepDtoSchema),
  ready: z
    .object({
      boardPath: z.string(),
      testCopyEnvId: z.uuid().optional(),
      baName: z.string().optional(),
      firstCardRef: z.string().optional(),
      crewNames: z.array(z.string()),
      builtWith: z.string(),
      code: z.string(),
      toolsInstalled: z.number().int(),
      /** Set for a game from an upload: the ready page says "Your game" instead of "Code". */
      codeLabel: z.string().optional(),
    })
    .optional(),
  /** "One project per game": the next game of the upload that has no project yet. */
  nextGame: z.object({ uploadId: z.uuid(), game: z.number().int(), title: z.string() }).optional(),
});
export type BootstrapJobDto = z.infer<typeof BootstrapJobDtoSchema>;
