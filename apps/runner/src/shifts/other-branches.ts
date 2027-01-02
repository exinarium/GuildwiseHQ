import { isRunnerOwnedBranch } from '@aom/shared';
import { git } from '../git/git.ts';
import type { JournalEntry } from '../git/ref-journal.ts';
import { withTrustedHistory } from '../git/trusted-history.ts';
import {
  type GuardInput,
  isOtherCardBranch,
  isSyncOnly,
  shiftHeadShas,
  siblingWorktreeBranches,
  snapshotBranches,
} from './guard.ts';

/**
 * GWP-538: without the main-clone shield nothing keeps a session from moving, creating or deleting another card's branch
 * (a per-command bind of a branch path plants empty files, GWP-480). At the end of a committing shift whose session ran
 * unfenced, the runner compares other cards' branches with the start and puts back what changed and is not excused, with
 * one compare-and-swap transaction through its own git (journaled, so a concurrent read-only rollback leaves it).
 */

export interface OtherBranchChange {
  branch: string;
  /** the value at the start; undefined: created during the shift */
  from?: string;
  /** the value now; undefined: deleted during the shift */
  to?: string;
  /** this shift's own work is the new tip (a violation); else a card notice */
  own: boolean;
}

export type OtherBranchInput = Pick<
  GuardInput,
  | 'worktree'
  | 'branchName'
  | 'branchesAtStart'
  | 'startedAtMs'
  | 'protectedBranches'
  | 'baseBranch'
  | 'cardRef'
  | 'projectKey'
  | 'ownTicketBranchPart'
  | 'cardBranchPrefix'
  | 'originTips'
> & {
  /** the runner's own ref writes since the shift started */
  refJournal?: () => readonly JournalEntry[];
  /** branches whose committing shift overlapped this one (that card's session is live) */
  committingBranches?: () => ReadonlySet<string>;
  /** test seam: a move that adds nothing beyond origin's tips or the start value (default: the private repository) */
  syncOnly?: (tip: string, before: string | undefined) => Promise<boolean>;
};

/** Other cards' branches that differ from the start (moved, created or deleted) and are not excused. */
export async function otherBranchChanges(input: OtherBranchInput): Promise<OtherBranchChange[]> {
  const now = await snapshotBranches(input.worktree);
  const start = input.branchesAtStart;
  const protectedSet = new Set([
    ...(input.protectedBranches ?? []),
    ...(input.baseBranch ? [input.baseBranch] : []),
  ]);
  const siblings = await siblingWorktreeBranches(input.worktree);
  const candidates = [...new Set([...Object.keys(start), ...Object.keys(now)])]
    .filter((b) => start[b] !== now[b])
    .filter((b) => b !== input.branchName && !isRunnerOwnedBranch(b) && !protectedSet.has(b))
    // only another card's branch (its name, or checked out in a sibling worktree); a non-card branch keeps the guard's
    // provenance rules (card 9)
    .filter((b) => isOtherCardBranch(b, input) || siblings.has(b))
    .sort();
  if (candidates.length === 0) return [];
  const since = (input.startedAtMs ?? Date.now()) - 2000;
  const journaled = new Set(
    (input.refJournal?.() ?? []).filter((e) => e.at >= since).map((e) => e.ref.replace(/^refs\/heads\//, '')),
  );
  const committing = input.committingBranches?.() ?? new Set<string>();
  const syncOnly =
    input.syncOnly ??
    ((tip: string, before: string | undefined) =>
      withTrustedHistory(input.worktree, (h) => isSyncOnly(h, tip, before, input.originTips ?? [])).catch(
        () => false,
      ));
  let shas: Set<string> | null | undefined;
  const out: OtherBranchChange[] = [];
  for (const b of candidates) {
    const from = start[b];
    const to = now[b];
    if (journaled.has(b) || committing.has(b)) continue; // the runner, or that card's live session
    if (to && (await syncOnly(to, from))) continue; // origin's tip or a reset backwards
    if (shas === undefined)
      shas = input.startedAtMs ? await shiftHeadShas(input as GuardInput).catch(() => null) : null;
    out.push({ branch: b, ...(from ? { from } : {}), ...(to ? { to } : {}), own: !!to && !!shas?.has(to) });
  }
  return out;
}

/**
 * Puts the changes back in one compare-and-swap `update-ref --stdin` through the runner's git. A branch that moved again
 * since it was read makes the transaction fail; each is then tried alone, and the ones that still fail are `raced` (left).
 */
export async function restoreOtherBranches(
  repo: string,
  changes: readonly OtherBranchChange[],
): Promise<{ restored: OtherBranchChange[]; raced: OtherBranchChange[] }> {
  if (changes.length === 0) return { restored: [], raced: [] };
  const line = (c: OtherBranchChange): string => {
    const ref = `refs/heads/${c.branch}`;
    if (c.from && c.to) return `update ${ref} ${c.from} ${c.to}`;
    if (c.from) return `create ${ref} ${c.from}`;
    return `delete ${ref} ${c.to}`;
  };
  const run = (list: readonly OtherBranchChange[]) =>
    git(repo, ['update-ref', '-m', 'put back another card branch', '--stdin'], {
      input: ['start', ...list.map(line), 'prepare', 'commit', ''].join('\n'),
    });
  if ((await run(changes)).exitCode === 0) return { restored: [...changes], raced: [] };
  const restored: OtherBranchChange[] = [];
  const raced: OtherBranchChange[] = [];
  for (const c of changes) ((await run([c])).exitCode === 0 ? restored : raced).push(c);
  return { restored, raced };
}

/** One line for a put-back branch: what it was changed to and the value that was removed. */
export function describeOtherBranch(c: OtherBranchChange): string {
  const s = (v?: string) => (v ? v.slice(0, 10) : '');
  if (c.from && c.to) return `${c.branch} (moved ${s(c.from)} -> ${s(c.to)})`;
  if (c.from) return `${c.branch} (deleted, was ${s(c.from)})`;
  return `${c.branch} (created at ${s(c.to)})`;
}
