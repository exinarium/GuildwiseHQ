import { git } from '../git/git.ts';
import { parseTree } from './blobs.ts';
import type { TreeEntry } from './types.ts';

export { BlobReader, looksBinary, parseTree } from './blobs.ts';

/**
 * Reads a repository at a commit without touching its working tree (no checkout, no worktree): the clone's own object
 * store through `git ls-tree` and `git cat-file --batch` (docs/design/project-graphs.md section 5, step 1).
 */

export async function resolveCommit(
  repoPath: string,
  ref: string | null | undefined,
): Promise<string | null> {
  for (const r of [ref, 'HEAD']) {
    if (!r) continue;
    const out = await git(repoPath, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]);
    if (out.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(out.stdout.trim())) return out.stdout.trim();
    // a remote-tracking working branch when the local branch does not exist
    if (r === ref) {
      const remote = await git(repoPath, ['rev-parse', '--verify', '--quiet', `origin/${r}^{commit}`]);
      if (remote.exitCode === 0 && /^[0-9a-f]{40,64}$/.test(remote.stdout.trim()))
        return remote.stdout.trim();
    }
  }
  return null;
}

/** The raw output of `git ls-tree -r -z -l --full-tree <commit>` (parsed by `parseTree`, in the graph worker for a job). */
export async function lsTree(repoPath: string, commit: string): Promise<string> {
  const r = await git(repoPath, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit]);
  if (r.exitCode !== 0) throw new Error('could not list the commit');
  return r.stdout;
}

/** Every blob of the commit (symlinks and submodules left out) with its size. */
export async function listTree(repoPath: string, commit: string): Promise<TreeEntry[]> {
  return parseTree(await lsTree(repoPath, commit));
}

/** Paths that changed between two commits: added, modified and deleted (no rename detection, so a move is both). */
export async function changedPaths(
  repoPath: string,
  from: string,
  to: string,
): Promise<{ changed: string[]; deleted: string[] } | null> {
  const r = await git(repoPath, ['diff', '--name-status', '--no-renames', '-z', from, to]);
  if (r.exitCode !== 0) return null;
  const parts = r.stdout.split('\0').filter((x) => x !== '');
  const changed: string[] = [];
  const deleted: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i] as string;
    const path = parts[i + 1] as string;
    if (status.startsWith('D')) deleted.push(path);
    else changed.push(path);
  }
  return { changed: changed.sort(), deleted: deleted.sort() };
}

export async function isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  const r = await git(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return r.exitCode === 0;
}
