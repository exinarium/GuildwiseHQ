import { z } from 'zod';

/**
 * A DevOps request the workstation's DevOps runtime refused (the runner's `runtime_role_refused`). The request is closed
 * as `failed` with this record and is not offered again until someone presses Retry or files it again.
 */
export const DevOpsRuntimeRefusalSchema = z.object({
  /** The runtime of the refused shift (`shifts.runtime`), for example `opencode`. */
  runtime: z.string().min(1).max(60),
  /** What was refused, in plain words ("a read-only scan", "this DevOps request"). */
  what: z.string().min(1).max(200),
  /** The runner's reason, without the `runtime_role_refused:` prefix. */
  why: z.string().min(1).max(2000),
});
export type DevOpsRuntimeRefusal = z.infer<typeof DevOpsRuntimeRefusalSchema>;
