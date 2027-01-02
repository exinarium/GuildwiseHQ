import { z } from 'zod';
import { DeskItemDtoSchema } from '../api/desk.ts';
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
  /** The open Desk items this step waits on, for this viewer (render them from the job's `questions`). */
  questionIds: z.array(z.uuid()).optional(),
  /** What the step is doing now that its question is answered ("Installing Node.js on Pieter's Mac..."). */
  progress: z.string().optional(),
  /** What the step goes on without, after a Not now. */
  without: z.array(z.string()).optional(),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  updatedAt: z.string(),
});
export type BootstrapStepDto = z.infer<typeof BootstrapStepDtoSchema>;

export const SetupQuestionFamilySchema = z.enum(['tool', 'environment', 'computer']);
export type SetupQuestionFamily = z.infer<typeof SetupQuestionFamilySchema>;

/** One need of the setup known before it starts (a starter tool, preparing the environment): one line of "Before we start". */
export const SetupNeedLineSchema = z.object({
  key: z.string(),
  family: SetupQuestionFamilySchema,
  label: z.string(),
  why: z.string(),
  computer: z.string(),
  state: z.enum(['later', 'asking', 'question', 'approved', 'refused', 'not_needed']),
  /** The Desk item that asks it, once it exists (render it from the job's `questions`). */
  deskItemId: z.uuid().optional(),
  laterText: z.string().optional(),
  refusedText: z.string().optional(),
});
export type SetupNeedLine = z.infer<typeof SetupNeedLineSchema>;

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
  /** The open Desk items the setup waits on, as this viewer sees them on the Desk (only on the job's own read). */
  questions: z.array(DeskItemDtoSchema).optional(),
  /**
   * The starter a Not now to one of the plan's tools stops (its tools are needed to make it); absent when the setup goes
   * on without the tool. Picks the refusal sentence of a tool question.
   */
  toolsNeededBy: z.string().optional(),
  /** "Before we start": the needs known from the plan (only on the job's own read). */
  upFront: z.object({ lines: z.array(SetupNeedLineSchema) }).optional(),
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
      /** What the project goes on without, after a Not now. */
      missing: z.array(z.string()).optional(),
    })
    .optional(),
});
export type BootstrapJobDto = z.infer<typeof BootstrapJobDtoSchema>;
