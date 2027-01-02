import { existsSync } from 'node:fs';
import { rm as fsRm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { Logger } from '../log.ts';

/**
 * Removal of a throw-away checkout a restart left behind (`<base>/<id>/checkout`) and its worktree entry in the runner's
 * clone. Shared by the after-merge run (`<data>/post-merge`) and the merge check (`<data>/merge-check/jobs`).
 */

export const LEFT_CHECKOUT_GIT_TIMEOUT_MS = 60_000;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export type CloneGit = (
  cwd: string,
  args: string[],
  o?: { timeoutMs?: number },
) => Promise<{ exitCode: number; stderr: string }>;

export interface LeftCheckoutDeps {
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  git?: CloneGit;
  rm?: (path: string) => Promise<void>;
  log: Logger;
  /** Log prefix, e.g. `post-merge` or `merge-check`. */
  label: string;
}

/**
 * Removes exactly `<base>/<id>/checkout` (id a plain uuid segment): `git worktree remove --force` in the clone, the folder,
 * and a `worktree prune` when the remove did not go through. Throws only on an unexpected error; callers catch.
 */
export async function removeLeftCheckout(
  base: string,
  id: string,
  remote: string | null,
  deps: LeftCheckoutDeps,
): Promise<void> {
  const b = resolve(base);
  const dest = resolve(b, id, 'checkout');
  if (!UUID_RE.test(id) || dirname(dirname(dest)) !== b) {
    deps.log.warn(`${deps.label} ${id}: refused to remove ${dest}`);
    return;
  }
  const git = deps.git ?? (await import('../git/git.ts')).git;
  const rmDir = deps.rm ?? ((path: string) => fsRm(path, { recursive: true, force: true }));
  const repo = remote ? await deps.findRepo(remote).catch(() => undefined) : undefined;
  let removed = false;
  // a folder already gone needs no remove (git refuses a path it does not list); the prune below drops its entry
  if (repo && existsSync(dest)) {
    const r = await git(repo.localPath, ['worktree', 'remove', '--force', dest], {
      timeoutMs: LEFT_CHECKOUT_GIT_TIMEOUT_MS,
    }).catch((err) => ({ exitCode: -1, stderr: errText(err) }));
    removed = r.exitCode === 0;
    if (!removed)
      deps.log.warn(`${deps.label} ${id}: git worktree remove failed: ${r.stderr.trim().slice(0, 200)}`);
  }
  // async: a node_modules tree must not block the event loop; force: a missing folder is fine
  await rmDir(dest);
  if (repo && !removed) {
    const pr = await git(repo.localPath, ['worktree', 'prune'], {
      timeoutMs: LEFT_CHECKOUT_GIT_TIMEOUT_MS,
    }).catch((err) => ({ exitCode: -1, stderr: errText(err) }));
    if (pr.exitCode !== 0)
      deps.log.warn(`${deps.label} ${id}: git worktree prune failed: ${pr.stderr.trim().slice(0, 200)}`);
  }
  deps.log.info(`${deps.label} ${id}: removed the checkout a restart left behind`);
}
