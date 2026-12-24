import { existsSync } from 'node:fs';
import { lstat, readdir, rmdir, stat } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import type { WorktreeSweepResult } from '@aom/shared';
import { statusLinesWithoutStubs } from '../adapters/sandbox-placeholders.ts';
import { currentBranch, git } from './git.ts';
import { removeWorktree } from './worktrees.ts';

export interface SweepInput {
  /** `~/.aom-runner/worktrees`: card worktrees live at `<dir>/<KEY>-<project>/<REF>`. */
  worktreesDir: string;
  /** The server's answer: which of these paths belong to a live card. `null`: no answer (nothing is swept). */
  liveOf: (paths: string[]) => Promise<Set<string> | null>;
  /** Worktrees of shifts running right now; never touched. */
  busyPaths?: Iterable<string>;
  /** Clones to run `git worktree prune` in, besides the ones the removed worktrees belonged to. */
  repoPaths?: Iterable<string>;
  /** Messages about worktrees may still be in flight (a non-empty outbox): sweeping then could remove a live one. */
  outboxPending?: number;
  /**
   * An orphan folder (not a registered worktree: no usable `.git`, or one pointing at a clone that no longer lists it) is
   * removed only when it has not been touched for this long, so a worktree being created is never taken. Default 1 hour.
   */
  orphanMinAgeMs?: number;
  /** Test hook: the current time. */
  now?: number;
}

/**
 * Removes one git worktree through the removal guard (git/worktree-guard.ts): the server said its card is not live, and
 * the guard still refuses a folder a shift holds, one with uncommitted files, commits not on origin or an unreadable
 * status. A refusal is reported (`refused`, and `dirty` for uncommitted files), never forced.
 */
async function guardedRemove(
  path: string,
  repo: string,
  input: SweepInput,
  result: WorktreeSweepResult,
  runEnv = false,
): Promise<boolean> {
  try {
    const branch = await currentBranch(path);
    const r = await removeWorktree({
      path,
      deleteBranch: false,
      roots: [input.worktreesDir],
      guard: {
        cardFinished: true,
        busyPaths: input.busyPaths ?? [],
        ...(runEnv ? { localBranchesKeep: true } : {}),
      },
    });
    if (r.refused) {
      result.refused = result.refused ?? [];
      result.refused.push({
        kind: 'worktree',
        path,
        repoPath: repo,
        ...(branch ? { branch } : {}),
        rule: r.refused.rule,
        detail: r.refused.detail,
        needsPerson: r.refused.needsPerson,
      });
      if (r.refused.rule === 'uncommitted')
        result.dirty.push({ path, branch, files: await changedFiles(path) });
      else result.kept++;
      return false;
    }
    result.removed.push(path);
    result.removedWorktrees = result.removedWorktrees ?? [];
    result.removedWorktrees.push({ path, repoPath: repo, ...(branch ? { branch } : {}) });
    return true;
  } catch {
    result.kept++;
    return false;
  }
}

/** A busy path holds itself and every folder inside it (a run environment's folder, or the whole worktree root). */
export function isHeldBy(path: string, busy: readonly string[]): boolean {
  const p = resolve(path);
  return busy.some((b) => p === b || p.startsWith(b.endsWith(sep) ? b : `${b}${sep}`));
}

/** First 50 changed paths of a worktree (`git status --porcelain`, untracked files included). */
export async function changedFiles(path: string): Promise<string[]> {
  const r = await statusLinesWithoutStubs(path);
  if (!r.ok) return [];
  return r.lines
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^\S+\s+/, ''))
    .slice(0, 50);
}

const isDir = async (p: string) => (await stat(p).catch(() => null))?.isDirectory() ?? false;

async function listCandidates(worktreesDir: string): Promise<string[]> {
  const out: string[] = [];
  if (!existsSync(worktreesDir)) return out;
  for (const proj of await readdir(worktreesDir).catch(() => [])) {
    const projDir = join(worktreesDir, proj);
    if (!(await isDir(projDir))) continue;
    for (const ref of await readdir(projDir).catch(() => [])) {
      const p = join(projDir, ref);
      if (await isDir(p)) out.push(resolve(p));
    }
  }
  return out;
}

/** A run environment's folder (`<project>/run-<env>`): it holds one detached worktree per repository. */
const isRunDir = (path: string): boolean => /^run-[0-9a-f]{8}$/.test(basename(path));

/**
 * Sweeps one run environment folder (backlog #58). The server said its environment is not live (stopped for more than the
 * 24 hours manual environments keep their worktrees, or unknown to it). A worktree with uncommitted changes is
 * reported, not deleted; the folder goes only when every worktree in it could be removed.
 */
async function sweepRunDir(
  dir: string,
  input: SweepInput,
  result: WorktreeSweepResult,
  repos: Set<string>,
): Promise<void> {
  const children: string[] = [];
  for (const name of await readdir(dir).catch(() => [])) {
    const p = join(dir, name);
    if (await isDir(p)) children.push(p);
    else {
      result.kept++; // a stray file: not ours to judge
      return;
    }
  }
  let dirty = false;
  for (const c of children) {
    const repo = await repoOfWorktree(c);
    if (repo) repos.add(repo);
    if (!repo) {
      // not a worktree of ours
      result.kept++;
      dirty = true;
      continue;
    }
    if (!(await guardedRemove(c, repo, input, result, true))) dirty = true;
  }
  if (!dirty) {
    await rmdir(dir).then(
      () => result.removed.push(dir),
      () => {},
    );
  }
}

/** The clone a linked worktree belongs to (its common git dir's parent), or null when it is not a worktree. */
async function repoOfWorktree(path: string): Promise<string | null> {
  if (!existsSync(join(path, '.git'))) return null;
  const r = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (r.exitCode !== 0) return null;
  const common = r.stdout.trim();
  return /[\\/]\.git$/.test(common) ? common.slice(0, -5) : common;
}

/**
 * The runner's safety net (docs/design/phases.md, worktree and branch cleanup addendum): removes card worktrees whose
 * card is finalized, cancelled or unknown to the server, removes empty project folders and runs `git worktree prune`.
 * Conservative on purpose:
 * - the server decides which worktrees are live; with no answer, or with messages still in the outbox, nothing is removed;
 * - a worktree of a running shift is never removed;
 * - a worktree with uncommitted changes is never removed, whatever its card: a dead card's one is reported;
 * - branches are never deleted here (an unmerged branch is the BA's to list).
 */
export async function sweepWorktrees(input: SweepInput): Promise<WorktreeSweepResult> {
  const result: WorktreeSweepResult = {
    scanned: 0,
    kept: 0,
    removed: [],
    dirty: [],
    emptyDirsRemoved: [],
    pruned: 0,
  };
  const repos = new Set<string>([...(input.repoPaths ?? [])].map((p) => resolve(p)));
  const prune = async () => {
    for (const repo of repos) {
      if (existsSync(repo) && (await git(repo, ['worktree', 'prune'])).exitCode === 0) result.pruned++;
    }
  };
  if ((input.outboxPending ?? 0) > 0) {
    await prune();
    return { ...result, skipped: 'messages to the server are still queued' };
  }
  const candidates = await listCandidates(input.worktreesDir);
  result.scanned = candidates.length;
  const live = candidates.length ? await input.liveOf(candidates) : new Set<string>();
  if (!live) {
    await prune();
    return { ...result, skipped: 'the server did not answer' };
  }
  const busy = [...(input.busyPaths ?? [])].map((p) => resolve(p));
  for (const path of candidates) {
    if (live.has(path) || isHeldBy(path, busy)) {
      result.kept++;
      continue;
    }
    if (isRunDir(path)) {
      await sweepRunDir(path, input, result, repos);
      continue;
    }
    const repo = await repoOfWorktree(path);
    if (repo) {
      repos.add(repo);
      await guardedRemove(path, repo, input, result);
      continue;
    }
    if ((await readdir(path).catch(() => ['?'])).length > 0) {
      // Not a registered git worktree and not empty, and the server does not know it as live: an orphan left by a
      // crashed create, a pruned registration or a deleted clone (this is where whole copies of a repository stayed).
      // Removed only once it has been idle for a while, and never through a symlink.
      const st = await lstat(path).catch(() => null);
      const idle = (input.now ?? Date.now()) - (st?.mtimeMs ?? Date.now());
      if (!st || st.isSymbolicLink() || idle < (input.orphanMinAgeMs ?? 3_600_000)) {
        result.kept++;
        continue;
      }
    }
    try {
      await removeWorktree({ path, deleteBranch: false, roots: [input.worktreesDir] });
      result.removed.push(path);
    } catch {
      result.kept++;
    }
  }
  // Empty project folders (and the empty leftovers of removed worktrees).
  if (existsSync(input.worktreesDir)) {
    for (const proj of await readdir(input.worktreesDir).catch(() => [])) {
      const projDir = join(input.worktreesDir, proj);
      if (!(await isDir(projDir))) continue;
      if ((await readdir(projDir).catch(() => ['?'])).length === 0) {
        await rmdir(projDir).then(
          () => result.emptyDirsRemoved.push(projDir),
          () => {},
        );
      }
    }
  }
  await prune();
  return result;
}
