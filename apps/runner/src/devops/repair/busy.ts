import { worktreeHolders } from '../../adapters/sandbox-placeholders.ts';

/** How long a shift start waits for a long repair that holds its worktree before it is rejected. */
export const REPAIR_START_WAIT_MS = 20 * 60 * 1000;
const POLL_MS = 2_000;

/** Does a repair hold `cwd` right now (`runner:repair:` hold)? */
export const repairHolds = (cwd: string): boolean =>
  worktreeHolders(cwd).some((h) => h.startsWith('runner:repair:'));

/** Waits until no repair holds `cwd`; false when it still does after `limitMs`. */
export async function waitRepairDone(cwd: string, limitMs: number, pollMs = POLL_MS): Promise<boolean> {
  const deadline = Date.now() + limitMs;
  while (repairHolds(cwd)) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await new Promise<void>((r) => {
      const t = setTimeout(r, Math.min(pollMs, left));
      t.unref?.();
    });
  }
  return true;
}
