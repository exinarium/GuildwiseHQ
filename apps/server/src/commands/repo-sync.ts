import { maskSecrets, type RepoSyncStatus, RepoSyncStatusSchema } from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { notFound } from '../errors.ts';
import { requestReleaseFacts } from '../release/facts.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { postAsFieldFor } from './commit-as.ts';
import {
  deliver,
  firstBranchEvents,
  hasOpenEmptyRepoItem,
  type RepoReportRefusal,
  repoReportRefusal,
} from './workstation-setup.ts';

/**
 * The local working branch against origin (backlog #57). The runner fetches, fast-forwards when that is safe and
 * reports the facts; the server stores the latest per workstation and repository and relays "Sync now".
 */

/** How old a stored check may be before the hello-time pass asks the runner again. */
const FRESH_MS = 10 * 60_000;

/**
 * `repo.sync_status` (periodic check) or the result of `repo.sync`: stores the latest state. Invalid input is dropped.
 * The reason is always written, so a status without one (an update, or an older runner) clears the earlier reason.
 */
export async function applyRepoSyncStatus(
  ctx: Ctx,
  workstationId: string,
  raw: unknown,
  opts: { expectedRepoId?: string } = {},
): Promise<void> {
  const p = RepoSyncStatusSchema.safeParse(raw);
  if (!p.success) return;
  const s: RepoSyncStatus = p.data;
  // GWP-536: a runner reports only on a clone it holds, for a project its user is an active member of. Anything else
  // writes nothing, asks nothing and sends nothing back (the release facts would carry the project's settings).
  const refused: RepoReportRefusal | 'not_the_command_repo' | null =
    opts.expectedRepoId !== undefined && opts.expectedRepoId !== s.repoId
      ? 'not_the_command_repo'
      : await repoReportRefusal(ctx.pool, workstationId, s.repoId);
  if (refused) {
    ctx.log.warn({ workstationId, repoId: s.repoId, check: refused }, `repo sync status refused: ${refused}`);
    return;
  }
  // GWP-458: the first branch of a repository reported empty re-runs the environment check of its projects. The cheap
  // read keeps the global append lock off the periodic heartbeat; the read under the lock is the one that counts.
  // GWP-476: only the projects where the reporting workstation's user is an active member are matched.
  if (branchOnOrigin(s) && (await hasOpenEmptyRepoItem(ctx.pool, s.repoId, workstationId))) {
    const asked = await withAppendTx(ctx.pool, async (tx) => {
      await writeSyncStatus(tx, workstationId, s);
      const { events, workstationIds } = await firstBranchEvents(
        ctx,
        tx,
        s.repoId,
        workstationId,
        s.workingBranch,
      );
      if (events.length) await ctx.store.append(events, { tx });
      return workstationIds;
    });
    if (asked.length) deliver(ctx, asked);
    ctx.services.dispatcher.trigger();
  } else await writeSyncStatus(ctx.pool, workstationId, s);
  // The heartbeat doubles as the "working branch ahead of main" trigger (throttled to 30 minutes per repository).
  await requestReleaseFacts(ctx, s.repoId, 'sync', { workstationId }).catch((err) =>
    ctx.log.error({ err }, 'release facts request failed'),
  );
}

/**
 * States the runner reports only after it found the working branch on origin (every state but `error` and
 * `no_remote`): proof that a repository reported empty has its first branch now.
 */
const branchOnOrigin = (s: RepoSyncStatus): boolean => s.state !== 'error' && s.state !== 'no_remote';

/** Stores the latest report of one clone. */
async function writeSyncStatus(db: Queryable, workstationId: string, s: RepoSyncStatus): Promise<void> {
  await exec(
    db,
    `INSERT INTO repo_sync_status (workstation_id, project_repo_id, working_branch, state, ahead, behind, dirty,
                                   on_branch, checked_out_branch, detail, checked_at, reason, reason_message)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (workstation_id, project_repo_id) DO UPDATE SET working_branch=EXCLUDED.working_branch,
       state=EXCLUDED.state, ahead=EXCLUDED.ahead, behind=EXCLUDED.behind, dirty=EXCLUDED.dirty,
       on_branch=EXCLUDED.on_branch, checked_out_branch=EXCLUDED.checked_out_branch, detail=EXCLUDED.detail,
       checked_at=EXCLUDED.checked_at, reason=EXCLUDED.reason, reason_message=EXCLUDED.reason_message`,
    [
      workstationId,
      s.repoId,
      s.workingBranch,
      s.state,
      s.ahead,
      s.behind,
      s.dirty,
      s.onBranch,
      s.checkedOutBranch,
      s.detail ? maskSecrets(s.detail) : null,
      s.checkedAt,
      s.reason ?? null,
      s.reasonMessage ? maskSecrets(s.reasonMessage) : null,
    ],
  );
}

/** Queues `repo.sync` for one clone (the runner knows its path from the remote). */
async function queueSync(ctx: Ctx, workstationId: string, repoId: string): Promise<boolean> {
  const r = await one(
    ctx.pool,
    `SELECT project_id, remote_url_normalized, working_branch FROM project_repos
      WHERE id=$1 AND removed_at IS NULL AND working_branch IS NOT NULL`,
    [repoId],
  );
  if (!r) return false;
  const pending = await one(
    ctx.pool,
    `SELECT 1 FROM runner_commands WHERE workstation_id=$1 AND type='repo.sync' AND status IN ('pending','sent')
        AND payload->>'repoId' = $2`,
    [workstationId, repoId],
  );
  if (pending) return true;
  await enqueueRunnerCommand(ctx.pool, workstationId, 'repo.sync', {
    repoId,
    remoteUrlNormalized: r.remote_url_normalized,
    workingBranch: r.working_branch,
    ...(await postAsFieldFor(ctx.pool, r.project_id, workstationId, { write: false })),
  });
  return true;
}

/** "Sync now" (the workstation's owner). */
export async function requestRepoSync(
  ctx: Ctx,
  user: AuthSession['user'],
  input: { repoId: string; workstationId: string },
): Promise<void> {
  const w = await one(
    ctx.pool,
    `SELECT w.id FROM workstations w JOIN workstation_repos wr ON wr.workstation_id = w.id AND wr.project_repo_id = $3
      WHERE w.id=$1 AND w.user_id=$2 AND w.status='active'`,
    [input.workstationId, user.id, input.repoId],
  );
  if (!w) throw notFound('this workstation holds no clone of the repository');
  if (!(await queueSync(ctx, input.workstationId, input.repoId)))
    throw notFound('the repository has no confirmed working branch');
  void Promise.resolve(ctx.services.gateway.deliverPending(input.workstationId)).catch(() => undefined);
}

/**
 * After a workstation's repositories were matched (hello, rescan): asks the runner for a first check of every clone
 * whose working branch is confirmed and not checked within the last 10 minutes. This also tells the runner which
 * branch to keep in step; it then repeats the check on its own.
 */
export async function seedRepoSync(ctx: Ctx, workstationId: string): Promise<void> {
  const stale = await rows(
    ctx.pool,
    `SELECT wr.project_repo_id FROM workstation_repos wr
       JOIN project_repos pr ON pr.id = wr.project_repo_id AND pr.removed_at IS NULL AND pr.working_branch IS NOT NULL
       LEFT JOIN repo_sync_status s ON s.workstation_id = wr.workstation_id AND s.project_repo_id = wr.project_repo_id
      WHERE wr.workstation_id=$1 AND (s.checked_at IS NULL OR s.checked_at < $2 OR s.working_branch <> pr.working_branch)`,
    [workstationId, new Date(ctx.clock.now().getTime() - FRESH_MS)],
  );
  for (const r of stale) await queueSync(ctx, workstationId, r.project_repo_id as string);
}
