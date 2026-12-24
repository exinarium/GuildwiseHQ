import { z } from 'zod';
import {
  HousekeepingSkipSchema,
  HousekeepingTrigger,
  HygieneHoursSchema,
  HygieneProblemKind,
} from '../hygiene/index.ts';
import { defineEvent, Id } from './define.ts';

/**
 * Repository hygiene events (docs/design/phases.md, "DevOps repository hygiene and the working branch").
 * `WorkstationHygieneChanged` is the workstation's cadence; the two reports feed the open findings that the BA reporter
 * turns into signals. Audience `org` of the workstation's owner.
 */
export const hygieneEvents = [
  defineEvent(
    'WorkstationHygieneChanged',
    z.object({ workstationId: Id, intervalHours: HygieneHoursSchema, changedBy: Id }),
  ),
  /** What one hygiene run found per repository (`problem` null: in order, which resolves its earlier findings). */
  defineEvent(
    'HygieneRepoReported',
    z.object({
      /** The DevOps hygiene request; absent for a routine housekeeping run (no request). */
      requestId: Id.optional(),
      workstationId: Id,
      repos: z.array(
        z.object({
          repoId: Id,
          projectId: Id,
          name: z.string(),
          problem: z.object({ kind: HygieneProblemKind, detail: z.string() }).nullable(),
          files: z.array(z.string()).default([]),
          /** The branches of the clone (agent branches left out), kept for the working-branch question's options. */
          branches: z.array(z.string()).default([]),
        }),
      ),
    }),
  ),
  /** The runner's stale-worktree sweep found worktrees of dead cards it did not delete (uncommitted changes). */
  defineEvent(
    'WorktreeSweepReported',
    z.object({
      workstationId: Id,
      requestId: Id.optional(),
      removed: z.number().int().nonnegative(),
      kept: z.number().int().nonnegative(),
      dirty: z.array(
        z.object({ path: z.string(), branch: z.string().nullable(), files: z.array(z.string()) }),
      ),
    }),
  ),
  /**
   * The audit record of one routine housekeeping run (no agent shift): per repository of one organization, what was
   * synced, what was removed, and what was left alone and why. One event per organization of the run; `error` alone
   * when the run failed.
   */
  defineEvent(
    'HousekeepingRan',
    z.object({
      runId: Id,
      workstationId: Id,
      orgId: Id,
      trigger: HousekeepingTrigger,
      cardId: Id.optional(),
      startedAt: z.string(),
      finishedAt: z.string(),
      repos: z
        .array(
          z.object({
            repoId: Id,
            synced: z.array(z.string().max(400)).max(100).default([]),
            removed: z
              .array(
                z.object({
                  kind: z.enum(['branch', 'worktree']),
                  branch: z.string().max(300).optional(),
                  path: z.string().max(1000).optional(),
                  reason: z.string().max(400),
                }),
              )
              .max(200)
              .default([]),
            skipped: z.array(HousekeepingSkipSchema).max(200).default([]),
          }),
        )
        .max(60)
        .default([]),
      error: z.string().max(400).optional(),
    }),
  ),
] as const;
