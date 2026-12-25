import { z } from 'zod';

/** One check that could not run before a conflict move (missing tool, offline install incomplete, no check sandbox). */
export const CheckNotRunSchema = z.object({
  name: z.string().max(200),
  command: z.string().max(1000),
  reason: z.string().max(600),
});
export type CheckNotRun = z.infer<typeof CheckNotRunSchema>;

/**
 * What the runner did with a DevOps conflict resolution (its own measurement; any copy the agent sends is dropped).
 * `applied`: the branch moved. `set_aside`: refused by a check that failed or a guard, kept on the quarantine branch.
 * `not_applied`: the resolution could not even be read into the main clone.
 */
export const ConflictMoveSchema = z.object({
  status: z.enum(['applied', 'set_aside', 'not_applied']),
  target: z.enum(['card', 'working']),
  branch: z.string().max(300),
  repoPath: z.string().max(1000),
  sha: z.string().max(64).optional(),
  quarantineRef: z.string().max(500).optional(),
  reason: z.string().max(2000).optional(),
  refusedBy: z.enum(['guard', 'check', 'other']).optional(),
  checksNotRun: z.array(CheckNotRunSchema).max(20).default([]),
  /** The safe lint/format fixes the runner committed on top of the resolution (absent: none). */
  autoFix: z
    .object({
      sha: z.string().max(64),
      files: z.array(z.string().max(500)).max(50),
      fixes: z.number().int().min(0),
    })
    .optional(),
  /** How many times format/lint findings went back to the DevOps shift before this result (absent: none). */
  returnedToShift: z.number().int().min(0).max(20).optional(),
});
export type ConflictMove = z.infer<typeof ConflictMoveSchema>;
