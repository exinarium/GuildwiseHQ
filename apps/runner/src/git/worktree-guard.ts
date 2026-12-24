import { existsSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { RemovalRule } from '@aom/shared';
import { heldByShift, statusLinesWithoutStubs } from '../adapters/sandbox-placeholders.ts';
import { tidyUpRefusal } from '../devops/tidy-up-rules.ts';
import { confineAny } from '../fs-safe.ts';
import { currentBranch, git, hasRemote, OriginReadError, originRefs, revParse } from './git.ts';

/**
 * The one guard every worktree removal goes through (routine housekeeping, the stale worktree sweep, the finished-card
 * cleanup and the server's `worktree.remove`). A worktree is never removed while a shift holds it, while its card is
 * live, while it has uncommitted files or commits that are on no branch of origin, or when it is on a protected branch.
 * Anything that cannot be read (git status, origin) refuses: the guard fails closed and the next run tries again.
 */

export interface WorktreeGuardInput {
  path: string;
  /** The runner's worktree folders: a path outside them is never removed. */
  roots: string[];
  /** Worktrees of running shifts and of shifts about to resume. */
  busyPaths?: Iterable<string>;
  /** The server's word on the card: false = live; 'unknown_card' = no card has this path (it must still be clean and pushed). */
  cardFinished: boolean | 'unknown_card';
  /** Origin's branch tips read in this run (ls-remote); read here when absent. */
  originTips?: Map<string, string | null>;
  /** App auth for that ls-remote (absent: plain git). */
  auth?: { args: string[]; env: Record<string, string> };
  wb?: string | null;
  mainBranch?: string | null;
  originHead?: string | null;
  /**
   * A run environment's detached checkout: commits that a local branch of the clone holds are safe too (removing the
   * checkout loses nothing). Never for a card worktree, whose own branch may be the only copy.
   */
  localBranchesKeep?: boolean;
}

export interface WorktreeRefusal {
  rule: RemovalRule;
  detail: string;
  /** A person (DevOps) has to look: the next run will not fix it on its own. */
  needsPerson: boolean;
}

/** Guard options a caller of `removeWorktree` passes (the path and roots are the removal's own). */
export type WorktreeGuardOptions = Omit<WorktreeGuardInput, 'path' | 'roots'>;

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Commits of `head` that are on none of `tips` ("<sha> <subject>"), at most `limit`; null when git cannot tell. */
async function commitsNotOn(
  cwd: string,
  head: string,
  tips: string[],
  limit = 200,
): Promise<string[] | null> {
  const r = await git(cwd, [
    'rev-list',
    '--format=oneline',
    `--max-count=${limit}`,
    head,
    '--not',
    ...tips,
    '--',
  ]);
  if (r.exitCode !== 0) return null;
  return r.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[0-9a-f]{40,64} /.test(l) || /^[0-9a-f]{40,64}$/.test(l));
}

/** Of `shas`, the ones that are commits in this clone's object store (one `cat-file --batch-check`). */
async function presentCommits(cwd: string, shas: string[]): Promise<string[]> {
  if (shas.length === 0) return [];
  const r = await git(cwd, ['cat-file', '--batch-check'], { input: `${shas.join('\n')}\n` });
  if (r.exitCode !== 0) return [];
  return r.stdout
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((p) => p[1] === 'commit' && !!p[0])
    .map((p) => p[0] as string);
}

/** Commits (shas) of `tip` whose patch is not in `upstream` (`git cherry`); null when git cannot tell. */
async function patchesNotIn(cwd: string, upstream: string, tip: string): Promise<string[] | null> {
  const r = await git(cwd, ['cherry', upstream, tip]);
  if (r.exitCode !== 0) return null;
  return r.stdout
    .split('\n')
    .filter((l) => l.startsWith('+ '))
    .map((l) => l.slice(2).trim());
}

/**
 * G4: is the worktree's HEAD (attached or detached) on origin? Safe when every commit of HEAD is contained in a branch
 * origin reported in this run, or its patch is already in origin's working branch or main; without a remote, when HEAD
 * is contained in the local working (or main) branch. Never reads the clone's remote-tracking refs.
 */
async function unpushedRefusal(input: WorktreeGuardInput, path: string): Promise<WorktreeRefusal | null> {
  const head = await revParse(path, 'HEAD');
  if (!head) return null; // no commit at all: nothing to lose
  if (input.localBranchesKeep) {
    const onBranch = await git(path, [
      'for-each-ref',
      '--count=1',
      '--contains',
      head,
      '--format=%(refname)',
      'refs/heads/',
    ]);
    if (onBranch.exitCode === 0 && onBranch.stdout.trim()) return null;
  }
  const listed = (shas: string[]) =>
    shas
      .slice(0, 10)
      .map(
        (l) =>
          `${l.slice(0, 10)}${l.length > 41 ? ` ${l.slice(l.indexOf(' ') + 1, l.indexOf(' ') + 60)}` : ''}`,
      )
      .join(', ');
  if (!(await hasRemote(path))) {
    const bases = [input.wb, input.mainBranch].filter((b): b is string => !!b);
    const tips = (await Promise.all(bases.map((b) => revParse(path, `refs/heads/${b}`)))).filter(
      (t): t is string => !!t,
    );
    const missing = tips.length ? await commitsNotOn(path, head, tips) : null;
    if (missing === null)
      return {
        rule: 'unpushed',
        detail: 'no remote, and the commits could not be compared with the local working branch',
        needsPerson: true,
      };
    if (missing.length === 0) return null;
    return {
      rule: 'unpushed',
      detail: `${missing.length} commit(s) are on no other branch: ${listed(missing)}`,
      needsPerson: true,
    };
  }
  let tipsByBranch = input.originTips;
  if (!tipsByBranch) {
    try {
      tipsByBranch = (await originRefs(path, 'all', input.auth)).tips;
    } catch (err) {
      return {
        rule: 'origin_unreadable',
        detail: err instanceof OriginReadError ? err.message.slice(0, 300) : 'origin could not be read',
        needsPerson: false,
      };
    }
  }
  const shas = [...new Set([...tipsByBranch.values()].filter((t): t is string => !!t))];
  const present = await presentCommits(path, shas);
  const missing = await commitsNotOn(path, head, present);
  if (missing === null)
    return {
      rule: 'origin_unreadable',
      detail: 'the commits could not be compared with origin',
      needsPerson: false,
    };
  if (missing.length === 0) return null;
  // (b) rebased, cherry-picked or squashed per commit into origin's working branch or main
  const presentSet = new Set(present);
  const upstreams = [input.wb, input.mainBranch]
    .filter((b): b is string => !!b)
    .map((b) => tipsByBranch.get(b) ?? null)
    .filter((t): t is string => !!t && presentSet.has(t));
  let still = missing.map((l) => l.split(' ')[0] as string);
  for (const up of upstreams) {
    const notIn = await patchesNotIn(path, up, head);
    if (notIn === null) continue;
    const n = new Set(notIn);
    still = still.filter((c) => n.has(c));
  }
  if (still.length === 0) return null;
  const keep = new Set(still);
  return {
    rule: 'unpushed',
    detail: `${still.length} commit(s) are not on origin: ${listed(missing.filter((l) => keep.has(l.split(' ')[0] as string)))}`,
    needsPerson: true,
  };
}

/** Why `input.path` must not be removed (null: it may go). The first rule that refuses wins. */
export async function worktreeRemovalRefusal(input: WorktreeGuardInput): Promise<WorktreeRefusal | null> {
  // G0: only inside the runner's worktree folders
  let path: string;
  try {
    path = confineAny(input.roots, input.path);
  } catch {
    return {
      rule: 'outside_roots',
      detail: "the folder is outside the runner's worktree folders",
      needsPerson: false,
    };
  }
  if (!existsSync(path)) return null; // nothing left to lose
  const commonDir = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const top = await git(path, ['rev-parse', '--path-format=absolute', '--show-toplevel']);
  if (commonDir.exitCode === 0 && top.exitCode === 0) {
    const common = commonDir.stdout.trim();
    const clone = /[\\/]\.git$/.test(common) ? common.slice(0, -5) : common;
    if (real(clone) === real(top.stdout.trim()))
      return { rule: 'outside_roots', detail: 'the folder is a clone, not a worktree', needsPerson: false };
  }
  // G1: a running (or resuming) shift works in it. A busy folder holds everything inside it too: a run environment's
  // folder, or the whole worktree root when the runner cannot tell which worktrees are held (fails closed).
  const here = real(path);
  const busy = [...(input.busyPaths ?? [])].map(real);
  if (
    busy.some((b) => here === b || here.startsWith(b.endsWith(sep) ? b : `${b}${sep}`)) ||
    heldByShift(path)
  )
    return { rule: 'held_by_shift', detail: 'a shift works in this folder', needsPerson: false };
  // G2: the card is live
  if (input.cardFinished === false)
    return { rule: 'card_not_finished', detail: 'its card is not finished', needsPerson: false };
  // G3: uncommitted files (git status that cannot be read refuses)
  const status = await statusLinesWithoutStubs(path);
  if (!status.ok)
    return { rule: 'status_unreadable', detail: 'git status could not be read', needsPerson: false };
  if (status.lines.length > 0) {
    const files = status.lines.map((l) => l.slice(3).trim()).filter(Boolean);
    return {
      rule: 'uncommitted',
      detail: `${files.length} uncommitted file(s): ${files.slice(0, 10).join(', ')}`.slice(0, 400),
      needsPerson: true,
    };
  }
  // G4: commits that are not on origin (attached or detached HEAD)
  const unpushed = await unpushedRefusal(input, path);
  if (unpushed) return { ...unpushed, detail: unpushed.detail.slice(0, 400) };
  // G5: a protected branch is never the one a removal takes
  const branch = await currentBranch(path);
  if (branch) {
    const why = tidyUpRefusal(branch, {
      wb: input.wb ?? null,
      mainBranch: input.mainBranch ?? null,
      originHead: input.originHead ?? null,
    });
    if (why) return { rule: 'protected', detail: why, needsPerson: false };
  }
  return null;
}
