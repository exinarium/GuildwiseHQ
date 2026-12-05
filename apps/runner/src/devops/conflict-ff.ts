import { isSafeGitRef } from '@aom/shared';
import { statusLinesWithoutStubs } from '../adapters/sandbox-placeholders.ts';
import { type BranchLedger, ledgerRepoKey } from '../git/branch-ledger.ts';
import { type ConflictRecords, conflictRefSnapshot } from '../git/conflict-record.ts';
import { casUpdateRef, git, type MoveTag, moveBranchAt } from '../git/git.ts';
import { gitIn, ingest, isAncestorIn, mergeTrees, withMergeRepo } from '../git/merge-repo.ts';
import { knowClone, latestTip, recordTip, ruleA } from '../git/pushable-tips.ts';
import { hasRunnerPrefix, tidyUpRefusal } from './tidy-up-rules.ts';

/**
 * runner-authority-fixes T7: the DevOps engineer never moves a card branch or the working branch. It resolves a conflict
 * on a scratch branch (`conflict/<name>-a<n>`, in a scratch worktree, by merging the base into it); after its terminal
 * "Resolved:" report the runner moves the real branch FORWARD to that result itself, only when every check holds:
 *
 * - the runner recorded this conflict itself (conflict-record.ts) for this repository, branch and current head;
 * - a card branch is a runner card branch (its ledger or a runner-fixed prefix), never a protected one;
 * - exactly one `conflict/<name>-a*` branch was created or moved during this shift, and its tip descends from the head;
 * - a working-branch result (hygiene pushes it without review) has exactly two parents, the recorded head and the
 *   recorded `origin/<wb>`, and differs from git's own merge of the two only in the paths git reports as conflicted;
 * - the move: checked out and clean, `merge --ff-only`; checked out but dirty, no move; not checked out, `update-ref`
 *   with the old value.
 *
 * Bound: a compromised server can at most move a branch forward onto a conflict the runner recorded, with commits made in
 * this shift; a card then goes through review again. A script forging a record is the D1 leftover.
 */

export type ConflictTarget =
  | { kind: 'card'; repoPath: string; branch: string; ref: string }
  | { kind: 'working'; repoPath: string; branch: string };

export type ConflictRefSnapshot = Map<string, string>;

const SHA = /^[0-9a-f]{40,64}$/;

/** The scratch branch prefix of a target (`conflict/<ref>-a`, `conflict/<wb with / as ->-a`). */
export const scratchPrefix = (t: ConflictTarget): string =>
  `refs/heads/conflict/${t.kind === 'card' ? t.ref : t.branch.replaceAll('/', '-')}-a`;

/** `refs/heads/conflict/*` -> sha (conflict-record.ts; the shift-start snapshot is only a fallback, Rework 1 B2). */
export { conflictRefSnapshot };

async function worktrees(repoPath: string): Promise<Array<{ path: string; branch: string | null }>> {
  const r = await git(repoPath, ['worktree', 'list', '--porcelain']);
  return r.stdout
    .split(/\n\n+/)
    .map((b) => ({
      path: /^worktree (.+)$/m.exec(b)?.[1] ?? '',
      branch: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1] ?? null,
    }))
    .filter((w) => w.path);
}

export interface ConflictResolution {
  moved: boolean;
  /** One plain sentence for the shift's progress and the log. */
  note: string;
  /** Working branch: the conflicted paths the resolution changed. */
  paths?: string[];
}

export async function applyConflictResolution(o: {
  target: ConflictTarget;
  /** The conflict refs when the shift started. */
  before: ConflictRefSnapshot;
  records: ConflictRecords | null;
  ledger?: BranchLedger;
  /**
   * gate-fixes-2 B2: the resolution the runner checked (`quarantineResolution`'s sha). When given, the checks and the
   * move use exactly this sha; `refs/heads/conflict/*` only names the scratch branch (an agent session can move it).
   */
  tip?: string;
}): Promise<ConflictResolution> {
  const t = o.target;
  const keep = (why: string): ConflictResolution => ({
    moved: false,
    note: `${t.branch} was not moved: ${why}`,
  });
  if (!isSafeGitRef(t.branch)) return keep('not a safe branch name');
  const repo = await ledgerRepoKey(t.repoPath);
  if (t.kind === 'card') {
    const refusal = tidyUpRefusal(t.branch, {});
    if (refusal) return keep(refusal);
    if (!hasRunnerPrefix(t.branch) && !o.ledger?.has(repo, t.branch))
      return keep('it is not a card branch of this runner');
  }
  const head = (
    await git(t.repoPath, ['rev-parse', '--verify', '-q', `refs/heads/${t.branch}`])
  ).stdout.trim();
  if (!SHA.test(head)) return keep('the branch does not exist in this clone');
  const record = o.records?.find(repo, t.branch, t.kind) ?? null;
  if (!record) return keep('this runner did not see a conflict on it');
  if (record.head !== head) return keep('it moved since the conflict was seen');
  // gate-fixes-2 B2: the head must still be a tip the runner trusts (a card branch: its latest record, Rule D; the
  // working branch: Rule A), so a resolution is never moved onto content an agent session left
  if (t.kind === 'card') {
    await knowClone(t.repoPath);
    if ((await latestTip(t.repoPath, `refs/heads/${t.branch}`))?.sha !== head)
      return keep('its head is not the one this runner last recorded');
  } else {
    // D1: ancestry is answered in the runner's private repository, where the commits came in by upload-pack
    const a = await withMergeRepo(t.repoPath, async (mr) => {
      const oh = record.originHead ?? null;
      if (oh && !(await ingest(mr, oh, { what: `origin's ${t.branch}` })).ok)
        return { push: false as const, notPushed: `origin's ${t.branch} could not be read` };
      return ruleA(t.repoPath, t.branch, head, oh, (x, y) => isAncestorIn(mr, x, y));
    });
    if (!a.push && 'notPushed' in a) return keep(a.notPushed);
  }

  // the refs as they were when the runner recorded the conflict (older records: the shift-start snapshot)
  const before: ConflictRefSnapshot = record.refs ? new Map(Object.entries(record.refs)) : o.before;
  const now = await conflictRefSnapshot(t.repoPath);
  const prefix = scratchPrefix(t);
  const candidates = [...now].filter(
    ([ref, sha]) =>
      ref.startsWith(prefix) && /^\d+$/.test(ref.slice(prefix.length)) && before.get(ref) !== sha,
  );
  if (candidates.length !== 1)
    return keep(
      candidates.length === 0
        ? `no ${prefix.slice('refs/heads/'.length)}<n> branch was made in this shift`
        : `more than one ${prefix.slice('refs/heads/'.length)}<n> branch was made in this shift`,
    );
  const [scratchRef, refTip] = candidates[0] as [string, string];
  if (o.tip && !SHA.test(o.tip)) return keep('the checked resolution is not a commit id');
  const tip = o.tip ?? refTip;
  const scratch = scratchRef.slice('refs/heads/'.length);
  if (tip === head) return keep(`${scratch} holds no resolution`);
  // D1: the checks read the runner's private repository: head, the resolution and (working branch) origin's head come in
  // by upload-pack (re-hashed), so a swapped object in the shared store cannot hide a path from the comparison
  const checked = await withMergeRepo(
    t.repoPath,
    async (mr): Promise<{ keep: string } | { paths?: string[] }> => {
      const need: Array<[string, string]> = [
        [t.branch, head],
        [scratch, tip],
      ];
      if (t.kind === 'working' && record.originHead) need.push([`origin's ${t.branch}`, record.originHead]);
      for (const [what, sha] of need) {
        const got = await ingest(mr, sha, { what });
        if (!got.ok) return { keep: `${what} could not be read into the runner's private repository` };
      }
      if (!(await isAncestorIn(mr, head, tip)))
        return { keep: `${scratch} does not build on ${t.branch} (merge the base into it, never rebase)` };
      if (t.kind !== 'working') return {};
      const originHead = record.originHead;
      if (!originHead) return { keep: 'the conflict record has no origin head' };
      const parents = (await gitIn(mr, ['rev-list', '--parents', '-n', '1', tip])).stdout
        .trim()
        .split(' ')
        .slice(1);
      if (parents.length !== 2 || !parents.includes(head) || !parents.includes(originHead))
        return { keep: `${scratch} is not one merge of ${t.branch} and origin/${t.branch}` };
      const merged = await mergeTrees(mr, head, originHead);
      if (merged.kind === 'error') return { keep: 'git could not compute the merge to compare with' };
      const tree = merged.kind === 'clean' ? merged.tree : null;
      // a conflicted merge has a tree too: merge-tree writes it with the markers
      const mergedTree =
        tree ??
        (
          await gitIn(mr, [
            '-c',
            `attr.tree=${head}`,
            'merge-tree',
            '--write-tree',
            '--no-messages',
            head,
            originHead,
          ])
        ).stdout
          .split('\n')[0]
          ?.trim() ??
        '';
      if (!SHA.test(mergedTree)) return { keep: 'git could not compute the merge to compare with' };
      const conflicted = merged.kind === 'conflict' ? merged.files : [];
      const diff = await gitIn(mr, ['diff', '--name-only', '--no-renames', mergedTree, `${tip}^{tree}`]);
      if (diff.exitCode !== 0) return { keep: 'the resolution could not be compared' };
      const changed = diff.stdout.split('\n').filter(Boolean);
      const extra = changed.filter((p) => !conflicted.includes(p));
      if (extra.length)
        return {
          keep: `${scratch} also changes files that were not in conflict (${extra.slice(0, 5).join(', ')})`,
        };
      return { paths: changed };
    },
  );
  if ('keep' in checked) return keep(checked.keep);
  const paths = checked.paths;

  // the move (a card branch's move is recorded, so a read-only shift of the card is not blamed for it)
  const tag: MoveTag | undefined = t.kind === 'card' ? { cardRef: t.ref, kind: 'conflict-merge' } : undefined;
  const wts = await worktrees(t.repoPath);
  const at = wts.find((w) => w.branch === t.branch);
  if (at) {
    const dirty = (await statusLinesWithoutStubs(at.path)).lines.join('\n').trim();
    if (dirty) return keep(`it is checked out in ${at.path} with uncommitted changes`);
    // B3: detached at the checked head, fast-forward to the checked sha, compare-and-swap
    const ff = await moveBranchAt(
      at.path,
      t.branch,
      head,
      'conflict resolution fast-forward',
      () => git(at.path, ['merge', '--ff-only', tip]),
      ['merge', '--abort'],
      tag,
    );
    if (!ff.ok) return keep(`the fast-forward failed: ${ff.reason}`);
    if (ff.sha !== tip) return keep('the fast-forward did not end at the checked resolution');
  } else {
    const u = await casUpdateRef(
      t.repoPath,
      `refs/heads/${t.branch}`,
      tip,
      head,
      'conflict resolution fast-forward',
      tag,
    );
    if (u.exitCode !== 0) return keep('it moved meanwhile');
  }
  await recordTip(t.repoPath, `refs/heads/${t.branch}`, tip, 'conflict-ff');
  o.records?.drop(repo, t.branch, t.kind);
  // the scratch branch and its worktree go (a worktree with changes stays, and so does its branch)
  const scratchWt = wts.find((w) => w.branch === scratch);
  const removed =
    !scratchWt || (await git(t.repoPath, ['worktree', 'remove', '--', scratchWt.path])).exitCode === 0;
  if (removed) await git(t.repoPath, ['branch', '-D', '--', scratch]);
  return {
    moved: true,
    note: `the runner moved ${t.branch} forward to the resolution on ${scratch} (${tip.slice(0, 10)})${paths ? `; resolved files: ${paths.join(', ') || '(none)'}` : ''}`,
    ...(paths ? { paths } : {}),
  };
}
