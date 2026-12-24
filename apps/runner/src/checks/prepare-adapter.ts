import { prepareWorktree } from '../toolchain/prepare-worktree.ts';
import type { Platform } from '../toolchain/types.ts';
import type { CheckLaunch } from './run.ts';

export interface PrepareRequest {
  worktree: string;
  projectPath?: string;
  launch: (argv: string[], key: string) => Promise<CheckLaunch>;
}

export type PrepareOutcome = { ok: true } | { ok: false; problem: string };

/**
 * The one prepare adapter (offline dependency install) of the after-merge run, the suite jobs and the merge check:
 * `prepareWorktree` with the runner's lockfile trust, its first failed step named as the problem.
 */
export function prepareAdapter(o: {
  trustLockfile: boolean;
  platform?: Platform;
  prepare?: typeof prepareWorktree;
}): (r: PrepareRequest) => Promise<PrepareOutcome> {
  const run = o.prepare ?? prepareWorktree;
  return async (r) => {
    const res = await run({
      worktree: r.worktree,
      ...(r.projectPath ? { projectPath: r.projectPath } : {}),
      launch: r.launch,
      platform: o.platform ?? (process.platform as Platform),
      trustLockfile: o.trustLockfile,
    });
    if (res.ok) return { ok: true };
    const bad = res.steps.find((s) => s.status === 'failed');
    return { ok: false, problem: bad ? `${bad.name}: ${bad.detail ?? 'failed'}` : 'failed' };
  };
}
