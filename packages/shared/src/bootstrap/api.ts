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
  error: z
    .object({
      code: BootstrapErrorCodeSchema,
      title: z.string(),
      body: z.string(),
      /** Why the test copy failed: the failing step and its last output lines. */
      output: z.object({ reason: z.string(), lines: z.array(z.string()) }).optional(),
      /** An open Desk question that is the reason. */
      deskItemId: z.uuid().optional(),
    })
    .optional(),
  /** The last failure ever recorded for the step, kept after a retry. */
  lastError: z.object({ code: BootstrapErrorCodeSchema, at: z.string() }).optional(),
  canRetry: z.boolean(),
  canSkip: z.boolean(),
  /** The step failed, the computer has a DevOps engineer and no DevOps request for this step is open. */
  canAskDevops: z.boolean().optional(),
  /** The latest DevOps request for this step: open, or finished (done) or stopped (failed, cancelled) after the latest failure. */
  devopsHelp: z
    .object({ requestId: z.uuid(), state: z.enum(['open', 'finished', 'stopped']), text: z.string() })
    .optional(),
  skipLabel: z.string().optional(),
  note: z.string().optional(),
  needsYou: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('desk'),
        count: z.number().int(),
        /** The exact Desk item, with the full sentence (the test copy waiting for a tool). */
        deskItemId: z.uuid().optional(),
        text: z.string().optional(),
      }),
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
  /** The organization's active DevOps engineer on the job's computer; null: none (the ask button is not shown). */
  devopsName: z.string().nullable().optional(),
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
    })
    .optional(),
});
export type BootstrapJobDto = z.infer<typeof BootstrapJobDtoSchema>;
