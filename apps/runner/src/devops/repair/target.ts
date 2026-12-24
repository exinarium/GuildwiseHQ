import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import { isSafeGitRef } from '@aom/shared';
import { worktreeHolders } from '../../adapters/sandbox-placeholders.ts';
import { ledgerRepoKey } from '../../git/branch-ledger.ts';
import { git } from '../../git/git.ts';
import { secretPathOf } from '../guard.ts';
import { REPAIR_ANCHOR_PREFIX } from './backup.ts';
import type { Refusal, RepairDeps, RepairPlan, RepairTarget } from './types.ts';
import { refusal } from './words.ts';

/**
 * The repair framework's own protected set. `development` is added here only; the shell guard's PROTECTED_BRANCHES
 * stays as it is.
 */
export const REPAIR_PROTECTED_BRANCHES = ['main', 'master', 'develop', 'development', 'trunk'];

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export const inside = (p: string, root: string): boolean => p === root || p.startsWith(`${root}${sep}`);

/** Ids of the holders of `cwd` other than this repair's own hold (and the named `except` ids, a stopped shift's). */
export const otherHolders = (cwd: string, ownPrefix: string, except?: ReadonlySet<string>): string[] =>
  worktreeHolders(cwd).filter((h) => !h.startsWith(ownPrefix) && !except?.has(h));

/** A path in the runner's private data (other than the card's worktree and clone), the authority or install folder. */
export function signInPath(deps: RepairDeps, p: string, allowed: string[]): boolean {
  const abs = real(p);
  if (allowed.some((a) => inside(abs, a))) return false;
  return deps.privateRoots.some((r) => inside(abs, real(r)));
}

/** Builds the target from the request's own card and runs every refusal that depends only on the target. */
export async function resolveRepairTarget(
  deps: RepairDeps,
  ownHoldPrefix: string,
  except?: ReadonlySet<string>,
): Promise<{ target: RepairTarget } | { refused: Refusal }> {
  const c = deps.card;
  if (!c || !c.worktreePath || !c.branch || !c.remoteUrlNormalized || !c.projectKey || !c.ref)
    return { refused: refusal('no_card') };
  if (!isSafeGitRef(c.branch) || (c.workingBranch !== undefined && !isSafeGitRef(c.workingBranch)))
    return { refused: refusal('unsafe_ref', c.branch) };
  const protectedSet = new Set([
    ...REPAIR_PROTECTED_BRANCHES,
    ...deps.protectedBranches,
    ...(c.workingBranch ? [c.workingBranch] : []),
  ]);
  if (protectedSet.has(c.branch)) return { refused: refusal('protected_branch', c.branch) };
  if (!isAbsolute(c.worktreePath))
    return { refused: refusal('other_project', 'the worktree path is not absolute') };
  const worktree = real(c.worktreePath);
  // a secret or sign-in folder is refused before git ever runs there
  if (secretPathOf(worktree, deps.guard, true)) return { refused: refusal('secret_path', worktree) };
  const root = real(deps.worktreesRoot);
  if (!inside(worktree, root) || worktree === root)
    return { refused: refusal('other_project', `${worktree} is not inside the runner's worktrees`) };
  const folder = basename(dirname(worktree));
  if (
    basename(worktree) !== c.ref ||
    !folder.startsWith(`${c.projectKey}-`) ||
    dirname(dirname(worktree)) !== root
  )
    return {
      refused: refusal(
        'other_project',
        `${worktree} is not the folder of ${c.ref} in project ${c.projectKey}`,
      ),
    };
  if (signInPath(deps, worktree, [root])) return { refused: refusal('sign_in', worktree) };
  const busy = otherHolders(worktree, ownHoldPrefix, except);
  if (
    busy.length > 0 ||
    (except?.size ? deps.cardShiftActive?.(c.ref, except) : deps.cardShiftActive?.(c.ref))
  )
    return { refused: refusal('shift_holds_worktree', busy.join(', ') || `a shift of ${c.ref}`) };
  const commonOut = await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const adminOut = await git(worktree, ['rev-parse', '--absolute-git-dir']);
  if (commonOut.exitCode !== 0 || adminOut.exitCode !== 0)
    return { refused: refusal('other_project', `${worktree} is not a git worktree`) };
  const common = real(commonOut.stdout.trim());
  const admin = real(adminOut.stdout.trim());
  const clone = basename(common) === '.git' ? dirname(common) : common;
  if (secretPathOf(common, deps.guard, false)) return { refused: refusal('secret_path', common) };
  if (signInPath(deps, common, [])) return { refused: refusal('sign_in', common) };
  const repoKey = await ledgerRepoKey(worktree);
  if (repoKey !== c.remoteUrlNormalized)
    return { refused: refusal('other_project', `the worktree's repository is ${repoKey}, not the card's`) };
  // registered in that clone
  const list = await git(clone, ['worktree', 'list', '--porcelain']);
  const registered = list.stdout
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => real(l.slice('worktree '.length)));
  if (!registered.includes(worktree))
    return { refused: refusal('other_project', `${worktree} is not a worktree of ${clone}`) };
  const on = await git(worktree, ['symbolic-ref', '-q', '--short', 'HEAD']);
  const onBranch = on.exitCode === 0 ? on.stdout.trim() : null;
  if (onBranch && onBranch !== c.branch)
    return {
      refused: refusal('other_project', `the worktree is on ${onBranch}, not on the card branch ${c.branch}`),
    };
  if (!deps.ledger.has(repoKey, c.branch))
    return { refused: refusal('other_project', `the runner never made the branch ${c.branch}`) };
  // the common-dir locks and refs are shared by every worktree of the clone: checked per plan (planRefusal)
  return {
    target: {
      card: c,
      worktree,
      common,
      admin,
      clone,
      repoKey,
      branchRef: `refs/heads/${c.branch}`,
      protectedSet,
    },
  };
}

/** Is `ref` a protected branch (local or remote-tracking) of the target? */
export function protectedRef(target: RepairTarget, ref: string): boolean {
  const m = /^refs\/(?:heads|remotes\/[^/]+)\/(.+)$/.exec(ref);
  return !!m && target.protectedSet.has(m[1] as string);
}

/** The refusals that depend on what the plan touches. */
export function planRefusal(
  deps: RepairDeps,
  target: RepairTarget,
  plan: RepairPlan,
  id: string,
  opts: { anyRef?: boolean; ownHoldPrefix: string; commonHeldBy?: string[] },
): Refusal | null {
  for (const ref of plan.touches.refs) {
    if (!isSafeGitRef(ref)) return refusal('unsafe_ref', ref);
    if (protectedRef(target, ref)) return refusal('protected_branch', ref);
    const allowed =
      ref === target.branchRef || ref.startsWith(`${REPAIR_ANCHOR_PREFIX}/${id}/`) || opts.anyRef === true;
    if (!allowed) return refusal('protected_branch', `${ref} is not the card branch`);
  }
  for (const f of plan.touches.files) {
    const abs = resolve(f);
    if (!inside(abs, target.worktree) && !inside(abs, target.common) && !inside(abs, target.admin))
      return refusal('other_project', `${abs} is outside the card's worktree and clone`);
    if (secretPathOf(abs, deps.guard, false)) return refusal('secret_path', abs);
    if (signInPath(deps, abs, [target.worktree, target.common, target.admin])) return refusal('sign_in', abs);
  }
  if (opts.commonHeldBy && opts.commonHeldBy.length > 0)
    return refusal('shift_holds_worktree', opts.commonHeldBy.join(', '));
  return null;
}

/** The holders of every other worktree of the clone (for actions on the shared common dir). */
export async function cloneHolders(target: RepairTarget, ownPrefix: string): Promise<string[]> {
  const list = await git(target.clone, ['worktree', 'list', '--porcelain']);
  const out: string[] = [];
  for (const l of list.stdout.split('\n')) {
    if (!l.startsWith('worktree ')) continue;
    out.push(...otherHolders(real(l.slice('worktree '.length)), ownPrefix));
  }
  return out;
}
