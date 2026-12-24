import { readdirSync } from 'node:fs';
import { git } from '../../git/git.ts';
import { readManifest, repairsRoot } from './backup.ts';
import type { RepairContext } from './types.ts';

export const isAncestor = async (cwd: string, a: string, b: string): Promise<boolean> =>
  (await git(cwd, ['merge-base', '--is-ancestor', a, b])).exitCode === 0;

export const resolveCommit = async (cwd: string, rev: string): Promise<string | null> => {
  const r = await git(cwd, ['rev-parse', '--verify', '-q', `${rev}^{commit}`]);
  return r.exitCode === 0 ? r.stdout.trim() || null : null;
};

/**
 * The commits the runner's own records tie to this card: the latest recorded tip of the card branch, the runner's
 * moves of it, the sha it pushed, the anchors of this card's own repair backups, and the HEAD of the card's worktree.
 */
export async function cardAnchors(ctx: RepairContext): Promise<string[]> {
  const { deps, target } = ctx;
  const out = new Set<string>();
  const tip = deps.tips?.latest(target.repoKey, target.branchRef);
  if (tip) out.add(tip.sha);
  for (const m of deps.moves?.forBranch(target.repoKey, target.card.branch, target.card.ref) ?? []) {
    out.add(m.from);
    out.add(m.to);
  }
  const pushed = deps.ledger.pushedSha(target.repoKey, target.card.branch);
  if (pushed) out.add(pushed);
  let ids: string[] = [];
  try {
    ids = readdirSync(repairsRoot(deps.dataDir));
  } catch {}
  for (const id of ids) {
    const m = readManifest(deps.dataDir, id);
    if (m && m.card.ref === target.card.ref && m.repoKey === target.repoKey)
      for (const sha of Object.values(m.anchors)) out.add(sha);
  }
  const head = await resolveCommit(target.worktree, 'HEAD');
  if (head) out.add(head);
  return [...out].filter((s) => /^[0-9a-f]{40,64}$/.test(s));
}

/**
 * Does `sha` belong to the card? Not reachable from any protected branch (base history), and equal to or an ancestor
 * of a card anchor. Returns the reason it does not, or null.
 */
export async function notCardCommit(ctx: RepairContext, sha: string): Promise<string | null> {
  const { target } = ctx;
  const refs = await git(target.worktree, [
    'for-each-ref',
    '--format=%(refname)',
    'refs/heads',
    'refs/remotes',
  ]);
  for (const ref of refs.stdout.split('\n').filter(Boolean)) {
    const m = /^refs\/(?:heads|remotes\/[^/]+)\/(.+)$/.exec(ref);
    if (!m || !target.protectedSet.has(m[1] as string)) continue;
    if (await isAncestor(target.worktree, sha, ref)) return `${sha.slice(0, 8)} is history of ${m[1]}`;
  }
  for (const a of await cardAnchors(ctx))
    if (a === sha || (await isAncestor(target.worktree, sha, a))) return null;
  return `${sha.slice(0, 8)} is not in the card's recorded history`;
}
