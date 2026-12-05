import { rmSync } from 'node:fs';
import { git } from '../git/git.ts';
import { hasCommit } from './bundle.ts';
import { fillDeploySubmodules } from './submodules.ts';

export type DetachedCheckout =
  | { path: string; commit: string; cleanup: () => Promise<void> }
  | {
      refused: 'no_checkout' | 'commit_unavailable';
      /** The submodule problem, when a submodule could not be filled. */
      submodule?: string;
    };

/**
 * A detached checkout of one commit of a repository's local clone, with its submodules filled at their pins (a deploy and
 * a CI run). The commit is fetched from the working branch when the clone lacks it; `fetchSha` also tries the commit
 * itself once (a pinned submodule commit need not be on the branch tip).
 */
export async function detachedCheckout(o: {
  findRepo(remoteUrlNormalized: string): Promise<{ localPath: string } | undefined>;
  remoteUrlNormalized: string;
  branch: string | null;
  commit: string | null;
  dest: string;
  fetchSha?: boolean;
}): Promise<DetachedCheckout> {
  const repo = await o.findRepo(o.remoteUrlNormalized);
  if (!repo) return { refused: 'no_checkout' };
  let commit = o.commit;
  if (!commit || !(await hasCommit(repo.localPath, commit))) {
    const branch = o.branch;
    await git(repo.localPath, branch ? ['fetch', 'origin', branch] : ['fetch', 'origin'], {
      timeoutMs: 120_000,
    });
    if (!commit && branch) {
      const r = await git(repo.localPath, ['rev-parse', `origin/${branch}`]);
      commit = r.exitCode === 0 ? r.stdout.trim() : null;
    }
    if (commit && o.fetchSha && !(await hasCommit(repo.localPath, commit)))
      await git(repo.localPath, ['fetch', 'origin', commit], { timeoutMs: 120_000 });
    if (!commit || !(await hasCommit(repo.localPath, commit))) return { refused: 'commit_unavailable' };
  }
  rmSync(o.dest, { recursive: true, force: true });
  const add = await git(repo.localPath, ['worktree', 'add', '--detach', o.dest, commit]);
  if (add.exitCode !== 0) return { refused: 'no_checkout' };
  const cleanup = async () => {
    // git refuses `worktree remove` for a worktree with submodules: delete the folder and prune its entry instead
    const rm = await git(repo.localPath, ['worktree', 'remove', '--force', o.dest]);
    rmSync(o.dest, { recursive: true, force: true });
    if (rm.exitCode !== 0) await git(repo.localPath, ['worktree', 'prune']);
  };
  // A repository that holds another as a submodule (the cloud holds the core) builds only with it filled in.
  const sub = await fillDeploySubmodules(o.dest, repo.localPath, (n) => o.findRepo(n));
  if (sub) {
    await cleanup();
    return { refused: 'no_checkout', submodule: sub };
  }
  return { path: o.dest, commit, cleanup };
}
