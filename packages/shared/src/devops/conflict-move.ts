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
});
export type ConflictMove = z.infer<typeof ConflictMoveSchema>;
