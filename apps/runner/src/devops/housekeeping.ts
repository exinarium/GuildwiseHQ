import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile, chmod, mkdir, rename, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type {
  HousekeepingResult,
  HousekeepingRunPayload,
  HygieneReport,
  WorktreeSweepResult,
} from '@aom/shared';
import { safeSyncText } from '../git/sync-branch.ts';
import type { ChangeStateLookup } from './branch-cleanup.ts';
import { type HygieneDeps, runHygiene } from './hygiene.ts';

/**
 * Routine repository housekeeping (no DevOps agent shift, no person): the working branch sync and the removal of
 * finished cards' branches and worktrees that a DevOps hygiene request does, run by the runner itself on the server's
 * schedule and after a card is finalized. Every removal goes through the removal guard (git/worktree-guard.ts); what it
 * leaves alone is in the result's `skipped` and becomes a DevOps request on the server. Every run appends one line to
 * the local audit file.
 */

export interface HousekeepingDeps {
  /** Worktrees of running shifts, environments and chats, and of shifts about to resume: never removed. */
  busyPaths: () => string[];
  /** Ledger and app auth, as the DevOps hygiene routine has them (the supervisor's). */
  hygieneDeps: (
    postAs: HousekeepingRunPayload['postAs'],
  ) => Pick<HygieneDeps, 'appAuth' | 'ledger' | 'postAs'>;
  repoRoots: () => readonly string[];
  worktreeRoots: () => readonly string[];
  identity: () => Promise<{ name: string; email: string } | null>;
  signOff?: (postAs: HousekeepingRunPayload['postAs'], remoteUrlNormalized: string) => boolean;
  changeState?: ChangeStateLookup;
  /** The stale worktree sweep (runner.sweepWorktrees); not run after a card is finalized. */
  sweep?: () => Promise<WorktreeSweepResult>;
  /** `<data>/logs/housekeeping.jsonl`. */
  auditFile: string;
  now?: () => Date;
  log?: { warn: (msg: string, data?: Record<string, unknown>) => void };
}

/** The audit file is rotated to `.1` past this size. */
export const HOUSEKEEPING_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

const mask = (v: unknown): unknown => {
  if (typeof v === 'string') return safeSyncText(v);
  if (Array.isArray(v)) return v.map(mask);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x)]));
  return v;
};

/** Appends one masked JSON line (mode 0600, rotated at 5 MB). Never throws. */
export async function appendHousekeepingAudit(
  file: string,
  record: Record<string, unknown>,
  maxBytes = HOUSEKEEPING_AUDIT_MAX_BYTES,
): Promise<boolean> {
  try {
    await mkdir(dirname(file), { recursive: true });
    const size = (await stat(file).catch(() => null))?.size ?? 0;
    if (size > maxBytes) await rename(file, `${file}.1`).catch(() => {});
    await appendFile(file, `${JSON.stringify(mask(record))}\n`, { mode: 0o600 });
    await chmod(file, 0o600).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** The audit line of one run: what was synced, removed and skipped (and why), per repository. */
export function housekeepingAuditRecord(r: HousekeepingResult, spec?: HousekeepingRunPayload['spec']) {
  return {
    runId: r.runId,
    trigger: r.trigger,
    ...(r.cardId ? { cardId: r.cardId } : {}),
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    repos: r.report.repos.map((x) => ({
      repoId: x.repoId,
      localPath: spec?.repos.find((s) => s.repoId === x.repoId)?.localPath ?? null,
      synced: x.actions,
      removed: [
        ...x.cleaned.map((c) => ({
          kind: 'branch',
          branch: c.branch,
          worktree: c.worktree,
          origin: c.origin,
          local: c.local,
          reason: c.reason,
        })),
        ...x.removedBranches
          .filter((b) => !x.cleaned.some((c) => c.branch === b))
          .map((b) => ({ kind: 'branch', branch: b, reason: 'merged' })),
      ],
      skipped: x.skipped ?? [],
      ...(x.problem ? { problem: x.problem } : {}),
    })),
    ...(r.sweep
      ? {
          sweep: {
            removed: r.sweep.removed,
            removedWorktrees: r.sweep.removedWorktrees ?? [],
            refused: r.sweep.refused ?? [],
            ...(r.sweep.skipped ? { skipped: r.sweep.skipped } : {}),
            dirty: r.sweep.dirty.map((d) => d.path),
          },
        }
      : {}),
    ...(r.error ? { error: r.error } : {}),
  };
}

/** The audit line of the runner's own stale-worktree sweep (start-up and timer), with no server run behind it. */
export function localSweepAuditRecord(
  sweep: WorktreeSweepResult | null,
  startedAt: Date,
  finishedAt: Date,
  error?: string,
) {
  return housekeepingAuditRecord({
    runId: randomUUID(),
    trigger: 'local_sweep',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    report: { repos: [] },
    ...(sweep ? { sweep } : {}),
    ...(error ? { error: safeSyncText(error).slice(0, 400) } : {}),
  });
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Names the repository of each worktree the sweep removed or refused (a card worktree lives under the runner's worktree
 * folder, never inside its clone), and drops a sweep refusal the finished-card cleanup already reported for that path.
 */
export function attributeSweep(
  sweep: WorktreeSweepResult,
  repos: ReadonlyArray<{ repoId: string; localPath: string }>,
  report: HygieneReport,
): WorktreeSweepResult {
  const byClone = new Map(repos.map((r) => [real(r.localPath), r.repoId]));
  const repoIdOf = (repoPath?: string) => (repoPath ? byClone.get(real(repoPath)) : undefined);
  const reported = new Set(
    report.repos.flatMap((r) =>
      (r.skipped ?? []).filter((s) => s.path).map((s) => `${s.rule}\0${real(s.path as string)}`),
    ),
  );
  const refused = (sweep.refused ?? [])
    .filter((s) => !s.path || !reported.has(`${s.rule}\0${real(s.path)}`))
    .map((s) => {
      const repoId = s.repoId ?? repoIdOf(s.repoPath);
      return repoId ? { ...s, repoId } : s;
    });
  return {
    ...sweep,
    ...(sweep.refused ? { refused } : {}),
    ...(sweep.removedWorktrees
      ? {
          removedWorktrees: sweep.removedWorktrees.map((w) => {
            const repoId = w.repoId ?? repoIdOf(w.repoPath);
            return repoId ? { ...w, repoId } : w;
          }),
        }
      : {}),
  };
}

/**
 * The paths no removal may take: the worktrees of running shifts, environments and chats, and of shifts waiting to
 * resume. When a persisted shift could not be read, its worktree is unknown, so the whole worktree root counts as held
 * (the removal guard and the sweep treat a busy folder as holding everything inside it): nothing is removed that run.
 */
export function removalBusyPaths(input: {
  held: readonly string[];
  resuming: { paths: readonly string[]; complete: boolean };
  worktreesRoot: string;
  warn?: (msg: string) => void;
}): string[] {
  const out = [...input.held, ...input.resuming.paths];
  if (!input.resuming.complete) {
    input.warn?.(
      'worktree removal: a persisted shift could not be read; no worktree is removed until it can be',
    );
    out.push(input.worktreesRoot);
  }
  return out;
}

const runKey = (p: HousekeepingRunPayload) => `${p.trigger}\0${p.cardId ?? ''}`;

export class Housekeeping {
  /** Settles when the last run asked for has finished; null when nothing is running or waiting. */
  private tail: Promise<void> | null = null;
  /** Runs asked for that have not started yet, in order. */
  private waiting: Array<{ key: string; promise: Promise<HousekeepingResult> }> = [];

  constructor(private readonly deps: HousekeepingDeps) {}

  /**
   * One run at a time, in the order asked: a run asked for while others are running or waiting starts after the last of
   * them (a FIFO), and a later ask for the same kind (trigger and card) joins the one still waiting. Never throws: an
   * error is in the result's `error`, and the run is still audited.
   */
  run(p: HousekeepingRunPayload): Promise<HousekeepingResult> {
    const key = runKey(p);
    const same = this.waiting.find((w) => w.key === key);
    if (same) return same.promise.then((r) => ({ ...r, runId: p.runId }));
    let promise: Promise<HousekeepingResult>;
    if (!this.tail) promise = this.once(p);
    else {
      promise = this.tail.then(() => {
        this.waiting = this.waiting.filter((w) => w.promise !== promise);
        return this.once(p);
      });
      this.waiting.push({ key, promise });
    }
    const tail: Promise<void> = promise.then(
      () => this.settled(tail),
      () => this.settled(tail),
    );
    this.tail = tail;
    return promise;
  }

  private settled(tail: Promise<void>): void {
    if (this.tail === tail) this.tail = null;
  }

  private async once(p: HousekeepingRunPayload): Promise<HousekeepingResult> {
    const now = () => (this.deps.now?.() ?? new Date()).toISOString();
    const startedAt = now();
    let report: HygieneReport = { repos: [] };
    let sweep: WorktreeSweepResult | undefined;
    let error: string | undefined;
    try {
      const identity = await this.deps.identity().catch(() => null);
      const run = await runHygiene(p.spec, this.deps.busyPaths(), {
        ...this.deps.hygieneDeps(p.postAs),
        repoRoots: this.deps.repoRoots(),
        worktreeRoots: this.deps.worktreeRoots(),
        ...(this.deps.changeState ? { changeState: this.deps.changeState } : {}),
        ...(this.deps.signOff
          ? { signOff: (url: string) => this.deps.signOff?.(p.postAs, url) ?? false }
          : {}),
        ...(identity ? { identity } : {}),
      });
      report = run.report;
      if (p.trigger !== 'card_finalized' && this.deps.sweep)
        sweep = attributeSweep(await this.deps.sweep(), p.spec.repos, report);
    } catch (err) {
      error = safeSyncText(err instanceof Error ? err.message : String(err)).slice(0, 400);
      this.deps.log?.warn('routine housekeeping failed', { error });
    }
    const result: HousekeepingResult = {
      runId: p.runId,
      trigger: p.trigger,
      ...(p.cardId ? { cardId: p.cardId } : {}),
      startedAt,
      finishedAt: now(),
      report,
      ...(sweep ? { sweep } : {}),
      ...(error ? { error } : {}),
    };
    await appendHousekeepingAudit(this.deps.auditFile, housekeepingAuditRecord(result, p.spec));
    return result;
  }
}
