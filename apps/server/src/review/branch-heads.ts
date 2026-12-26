import {
  type BranchHead,
  branchHeadMove,
  effectivePrReviewRepoSettings,
  type PrReviewPickup,
} from '@aom/shared';
import { nextFireAfter } from '../commands/schedules.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { parseStoredPrReviewSettings } from './repo-settings.ts';
import { requestReview } from './requests.ts';

/**
 * The merge trigger and the schedule of the PR review workflow. The pull request list also reads the head of the
 * repository's merge branch; a head that moved since the last list is a merge into that branch (reviewed as the merged
 * pull request when the git host links one and it is recorded, otherwise as the commit range). The schedule reviews the
 * commits on the merge branch since the head it reviewed last, when there are any.
 */

/** Schedules are evaluated in UTC (the presets are fixed times of day). */
export const PR_REVIEW_SCHEDULE_ZONE = 'UTC';

/**
 * The branch heads of one list answer, inside its transaction. Stores every head; a moved head requests a merge review
 * (the settings decide whether it starts anything). Returns the number of requests created.
 */
export async function applyBranchHeads(
  tx: Queryable,
  input: { projectId: string; repoId: string; branches: BranchHead[]; pickup: PrReviewPickup },
  now: Date,
): Promise<number> {
  let created = 0;
  for (const b of input.branches) {
    const prior = await one(
      tx,
      'SELECT head_sha FROM pr_review_branch_heads WHERE project_repo_id=$1 AND branch=$2 FOR UPDATE',
      [input.repoId, b.name],
    );
    const move = branchHeadMove((prior?.head_sha as string | undefined) ?? null, b.headSha);
    if (move.kind === 'unchanged') continue;
    await exec(
      tx,
      `INSERT INTO pr_review_branch_heads (project_repo_id, branch, head_sha, seen_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (project_repo_id, branch) DO UPDATE SET head_sha=EXCLUDED.head_sha, seen_at=EXCLUDED.seen_at`,
      [input.repoId, b.name, b.headSha, now],
    );
    if (move.kind !== 'moved') continue;
    const out = await requestReview(
      tx,
      {
        projectId: input.projectId,
        repoId: input.repoId,
        target: {
          kind: 'commit_range',
          branch: b.name,
          baseSha: move.baseSha,
          headSha: b.headSha,
          mergedPr: b.mergedPr,
        },
        source: 'merge',
        pickup: input.pickup,
      },
      now,
    );
    if (out.kind === 'created') created++;
  }
  return created;
}

/**
 * Is a schedule due: the first fire time after the last run (or, never run, after a day ago, so a new schedule fires at
 * its next time and not at once for every missed slot) is at or before now.
 */
export function scheduleDue(cron: string, lastAt: Date | null, now: Date): boolean {
  const from = lastAt ?? new Date(now.getTime() - 24 * 3_600_000);
  const next = nextFireAfter(cron, PR_REVIEW_SCHEDULE_ZONE, from);
  return next !== null && next.getTime() <= now.getTime();
}

/**
 * The scheduler pass: every repository whose settings turn the schedule on and whose cron is due requests a review of
 * the merge branch since the head it last reviewed on schedule (null: the head's first parent). A head that did not
 * move is nothing to review. Returns the projects that got a request (to start them now).
 */
export async function fireDuePrReviewSchedules(ctx: Ctx): Promise<string[]> {
  const now = ctx.clock.now();
  const repos = await rows(
    ctx.pool,
    `SELECT r.id, r.project_id, r.main_branch, r.pr_review_settings
       FROM project_repos r JOIN projects p ON p.id = r.project_id
      WHERE r.removed_at IS NULL AND p.status='active'
        AND r.pr_review_settings->'triggers'->>'schedule' = 'true'`,
  );
  const projects = new Set<string>();
  for (const r of repos) {
    const settings = effectivePrReviewRepoSettings(parseStoredPrReviewSettings(r.pr_review_settings));
    if (!settings.triggers.schedule || !settings.scheduleCron) continue;
    const mainBranch = (r.main_branch as string | null) ?? null;
    if (settings.mergeBranch === 'default' && mainBranch === null) continue;
    const branch = settings.mergeBranch === 'default' ? (mainBranch as string) : settings.mergeBranch;
    const cron = settings.scheduleCron;
    const fired = await withAppendTx(ctx.pool, async (tx) => {
      const head = await one(
        tx,
        `SELECT head_sha, last_scheduled_head, last_scheduled_at FROM pr_review_branch_heads
          WHERE project_repo_id=$1 AND branch=$2 FOR UPDATE`,
        [r.id, branch],
      );
      // the head is read by the list; until it was seen once there is nothing to review
      if (!head) return false;
      if (!scheduleDue(cron, head.last_scheduled_at ? new Date(head.last_scheduled_at) : null, now))
        return false;
      await exec(
        tx,
        `UPDATE pr_review_branch_heads SET last_scheduled_at=$3, last_scheduled_head=$4
          WHERE project_repo_id=$1 AND branch=$2`,
        [r.id, branch, now, head.head_sha],
      );
      // no new commits since the last scheduled review
      if (head.last_scheduled_head === head.head_sha) return false;
      const out = await requestReview(
        tx,
        {
          projectId: r.project_id as string,
          repoId: r.id as string,
          target: {
            kind: 'commit_range',
            branch,
            baseSha: (head.last_scheduled_head as string | null) ?? null,
            headSha: head.head_sha as string,
            mergedPr: null,
          },
          source: 'schedule',
          pickup: 'direct',
        },
        now,
      );
      return out.kind === 'created';
    });
    if (fired) projects.add(r.project_id as string);
  }
  return [...projects];
}
