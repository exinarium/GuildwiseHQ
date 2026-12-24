import {
  AUTOCOMMIT_MAX_DELETED_FILES,
  AUTOCOMMIT_MAX_DELETED_PERCENT,
  AUTOCOMMIT_PERCENT_MIN_FILES,
  AUTOCOMMIT_TREE_REVERT_DEPTH,
} from '../shifts/autocommit.ts';
import { git } from './git.ts';

/**
 * quiet-approvals S7: before the runner moves a real branch onto a resolution made in the box, it checks the resolution
 * itself (the project's configured checks run separately, in the check sandbox, by the supervisor):
 * - the resolution never restores the tree of an earlier commit of the branch (`tree_revert`: it would undo work);
 * - it never deletes a mass of tracked files (the leftovers commit's limits).
 */

export type GuardVerdict = { ok: true; changedPaths: string[] } | { ok: false; reason: string };

export async function resolutionGuards(repo: string, head: string, candidate: string): Promise<GuardVerdict> {
  const tree = async (rev: string) => (await git(repo, ['rev-parse', `${rev}^{tree}`])).stdout.trim();
  const candTree = await tree(candidate);
  if (!candTree) return { ok: false, reason: 'the resolution is not a commit this clone has' };
  const headTree = await tree(head);
  // an earlier commit of the branch (not the head itself) with exactly this tree: a revert of the work after it
  const log = await git(repo, [
    'log',
    `--max-count=${AUTOCOMMIT_TREE_REVERT_DEPTH}`,
    '--format=%H %T',
    `${head}~1`,
  ]);
  for (const line of log.stdout.split('\n')) {
    const [sha, t] = line.trim().split(' ');
    if (t && t === candTree && t !== headTree)
      return {
        ok: false,
        reason: `the resolution's tree equals the earlier commit ${String(sha).slice(0, 7)} (tree_revert): it would undo the commits after it`,
      };
  }
  const diff = await git(repo, ['diff', '--name-status', '--no-renames', head, candidate]);
  const lines = diff.stdout.split('\n').filter(Boolean);
  const deleted = lines.filter((l) => l.startsWith('D')).length;
  const tracked = (await git(repo, ['ls-tree', '-r', '--name-only', head])).stdout
    .split('\n')
    .filter(Boolean).length;
  if (
    deleted > AUTOCOMMIT_MAX_DELETED_FILES ||
    (deleted >= AUTOCOMMIT_PERCENT_MIN_FILES && deleted * 100 > AUTOCOMMIT_MAX_DELETED_PERCENT * tracked)
  )
    return {
      ok: false,
      reason: `the resolution deletes ${deleted} of ${tracked} tracked files (mass_deletion)`,
    };
  return { ok: true, changedPaths: lines.map((l) => l.split('\t').at(-1) as string) };
}

/** More paths than this and the resolution gets no automatic fix (`resolutionOwnPaths` returns none). */
export const RESOLUTION_OWN_PATHS_MAX = 500;

const nulList = (out: string): string[] => out.split('\0').filter(Boolean);

/**
 * The files only the merge produced: regular files of the resolution whose content differs from the branch head and from
 * every merged-in parent (the second and later parents of the merge commits on the first-parent chain head..candidate).
 * A file equal to either side, a deletion, a symlink or a submodule is never in it. No merge commit: none. Above
 * `RESOLUTION_OWN_PATHS_MAX`: none.
 */
export async function resolutionOwnPaths(
  repo: string,
  head: string,
  candidate: string,
): Promise<string[]> {
  const merges = (
    await git(repo, ['rev-list', '--first-parent', '--merges', `${head}..${candidate}`])
  ).stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const others = new Set<string>();
  for (const m of merges) {
    const parents = (await git(repo, ['rev-list', '--parents', '-n', '1', m])).stdout.trim().split(/\s+/);
    for (const p of parents.slice(2)) others.add(p);
  }
  if (others.size === 0) return [];
  const differ = async (from: string): Promise<Set<string>> => {
    const r = await git(repo, [
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      '--diff-filter=d',
      from,
      candidate,
    ]);
    if (r.exitCode !== 0) throw new Error(`git diff failed: ${r.stderr.trim().slice(0, 300)}`);
    return new Set(nulList(r.stdout));
  };
  let scope = [...(await differ(head))];
  for (const p of others) {
    const vs = await differ(p);
    scope = scope.filter((x) => vs.has(x));
  }
  if (scope.length === 0 || scope.length > RESOLUTION_OWN_PATHS_MAX) return [];
  const tree = await git(repo, ['ls-tree', '-z', candidate, '--', ...scope]);
  const regular = new Set<string>();
  for (const entry of nulList(tree.stdout)) {
    const tab = entry.indexOf('\t');
    const [mode, type] = entry.slice(0, tab).split(' ');
    if (type === 'blob' && (mode === '100644' || mode === '100755')) regular.add(entry.slice(tab + 1));
  }
  return scope.filter((x) => regular.has(x)).sort();
}
