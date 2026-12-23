import { randomUUID } from 'node:crypto';
import {
  configuredForPrReview,
  GitRefSchema,
  type OrgRole,
  PR_REVIEW_CAPABILITY,
  PR_REVIEW_FOLLOWUP_CAPABILITY,
  PR_REVIEW_INTENT_CAPABILITY,
  PR_REVIEW_PAIR_CAPABILITY,
  PR_REVIEW_RANGE_CAPABILITY,
  PR_REVIEW_SETTINGS_CAPABILITY,
  PR_REVIEW_TIMEOUT_MS,
  type PreviousRound,
  PrRepoVisibilitySchema,
  PrReviewRunPayloadSchema,
  PrReviewRunRangeSchema,
  type PrReviewRunState,
  reviewerModelFor,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { conflict } from '../errors.ts';
import { latestRecordedReplay } from '../queries/pr-replays.ts';
import { manualReviewAction } from '../review/manual-action.ts';
import { mayStart } from '../review/may-start.ts';
import { loadPrReviewRepoSettings, parseStoredPrReviewSettings } from '../review/repo-settings.ts';
import { pickReviewerWorkstation, reviewerGate } from '../review/reviewer-gate.ts';
import { reviewersFor } from '../review/reviewers-for.ts';
import { reviewWorkItemFor } from '../review/work-item.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { postAsFieldFor } from './commit-as.ts';
import { projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { requireSpendOwner } from './pr-review-cap.ts';

/**
 * Review rounds (GWP-204). A round is the unit one review is made of: one reviewer run (the first reviewer) or two (the
 * first and the second reviewer, Opus), started together on one workstation. The server waits for every run, merges
 * their findings and posts once; one timeout or failure ends the whole round with nothing posted.
 */

/** A run still waiting past its limit plus this grace is timed out by the server (the runner or its answer is lost). */
export const RUN_GRACE_MS = 5 * 60_000;
export const MAX_RUNNING_PER_REPO = 1;

export { reviewersFor };

// ---- the switch ------------------------------------------------------------------------------------------------

/**
 * The owner switches the second reviewer on or off for live PR-only pull requests. Switching it on needs a recorded
 * replay (409 `replay_required`) and a PR-only repository (409 `no_pr_only_repo`); switching it off is always allowed.
 * A round that is running keeps the reviewers it started with. No event when nothing changes.
 */
export async function setSecondReviewer(
  ctx: Ctx,
  user: { id: string },
  org: { id: string; role: OrgRole | null },
  projectId: string,
  enabled: boolean,
): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const p = await requireSpendOwner(tx, user, org, projectId);
    const row = await one(tx, 'SELECT pr_review_second_reviewer FROM projects WHERE id=$1 FOR UPDATE', [
      projectId,
    ]);
    let replayId: string | null = null;
    if (enabled) {
      const repo = await one(
        tx,
        'SELECT 1 AS x FROM project_repos WHERE project_id=$1 AND pr_only AND removed_at IS NULL LIMIT 1',
        [projectId],
      );
      if (!repo)
        throw conflict(
          'no_pr_only_repo',
          'the second reviewer reviews PR-only repositories; this project has none',
        );
      const replay = await latestRecordedReplay(tx, projectId);
      if (!replay)
        throw conflict(
          'replay_required',
          'record a 20-PR replay for this project before switching on the second reviewer',
        );
      replayId = replay.id;
    }
    if (Boolean(row?.pr_review_second_reviewer) === enabled) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type: 'ProjectSecondReviewerSet', payload: { projectId, enabled, by: user.id, replayId } },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
  });
}

// ---- starting a round ------------------------------------------------------------------------------------------

export type StartResult =
  | { started: true; target: string; roundId: string; runIds: string[] }
  | {
      started: false;
      reason: 'gone' | 'not_eligible' | 'running' | 'closed' | 'not_ready' | 'concurrency' | 'stale';
      detail?: string;
    };

/**
 * The only place a review starts. Inside the caller's transaction: locks the pull request row, appends
 * `PrReviewRoundStarted` and, per reviewer of the round, `PrReviewRunStarted` and a queued `pr_review.run` on ONE
 * workstation. `auto` (the dispatcher) checks `mayStart` and the concurrency limits; `manual` (the owner) checks neither
 * the cap nor the concurrency limits. A pair never falls back to one reviewer: a workstation without
 * `pr-review-pair:1` is `runner_outdated`. The caller delivers the commands after the commit.
 */
export async function startPrReviewRound(
  ctx: Ctx,
  tx: Tx,
  input: {
    projectId: string;
    prReviewId: string;
    trigger: 'auto' | 'manual';
    requestedBy: string | null;
    enforceConcurrency: boolean;
    /** Manual only: the timed-out review the page showed. A different latest review means the page is out of date. */
    expectedPreviousRunId?: string;
    /**
     * A follow-up round on a reviewed pull request: reviews only the commits since the last posted round, with that
     * round's open findings as context. Needs a `pr-review-followup:1` workstation.
     */
    followUp?: boolean;
  },
): Promise<StartResult> {
  const now = ctx.clock.now();
  // the pull request row is the lock: two passes never start two rounds for it
  const row = await one(
    tx,
    `SELECT pr.id, pr.project_repo_id, pr.change_id, pr.title, pr.base_branch, pr.review_state, pr.closed_at,
            pr.url, pr.head_branch, pr.subject_kind, pr.range_base_sha, pr.range_head_sha, r.remote_url_normalized,
            r.pr_only, r.pr_review_settings, oc.cross_repo, poll.repo_visibility
       FROM pr_reviews pr JOIN project_repos r ON r.id = pr.project_repo_id
       LEFT JOIN pr_open_changes oc ON oc.project_repo_id = pr.project_repo_id AND oc.change_id = pr.change_id
       LEFT JOIN pr_review_polls poll ON poll.project_repo_id = pr.project_repo_id
      WHERE pr.id=$1 AND pr.project_id=$2 FOR UPDATE OF pr`,
    [input.prReviewId, input.projectId],
  );
  if (!row) return { started: false, reason: 'gone' };
  if (row.closed_at) return { started: false, reason: 'closed' };
  // a commit range subject (a merge, a step or a schedule asked for it): reviewed once, never a follow-up
  const isRange = row.subject_kind === 'commit_range';
  const followUp = !isRange && input.followUp === true && row.review_state === 'reviewed';
  // PR-only, or settings that turn on the pull request or merge trigger; a range subject was asked for explicitly
  const configured =
    isRange ||
    configuredForPrReview(row.pr_only === true, parseStoredPrReviewSettings(row.pr_review_settings));
  if ((row.review_state !== 'not_reviewed' && !followUp) || !configured)
    return { started: false, reason: 'not_eligible' };
  let rerunOfRunId: string | null = null;
  let previous: PreviousRound | undefined;
  if (followUp) {
    const running = await one(
      tx,
      `SELECT 1 AS x FROM pr_review_rounds WHERE pr_review_id=$1 AND state IN ('running','posting') LIMIT 1`,
      [input.prReviewId],
    );
    if (running) return { started: false, reason: 'running' };
    previous = await previousRound(tx, input.prReviewId);
    if (!previous) return { started: false, reason: 'not_eligible' };
  } else if (isRange) {
    // the size check and the manual action rules are pull request rules; a range starts once
    const last = await one(tx, 'SELECT 1 AS x FROM pr_review_rounds WHERE pr_review_id=$1 LIMIT 1', [
      input.prReviewId,
    ]);
    if (last) return { started: false, reason: 'not_eligible' };
  } else if (input.trigger === 'auto') {
    if (!(await mayStart(tx, input.prReviewId))) return { started: false, reason: 'not_eligible' };
  } else {
    const last = await one(
      tx,
      `SELECT id, state FROM pr_review_rounds WHERE pr_review_id=$1 ORDER BY started_at DESC LIMIT 1`,
      [input.prReviewId],
    );
    const action = manualReviewAction({
      reviewState: 'not_reviewed',
      closed: false,
      prOnly: true,
      lastRun: last
        ? {
            id: last.id as string,
            state: last.state === 'posting' ? 'completed' : (last.state as PrReviewRunState),
          }
        : null,
    });
    if ('refused' in action) return { started: false, reason: action.refused };
    if (input.expectedPreviousRunId && input.expectedPreviousRunId !== action.previousRunId)
      return { started: false, reason: 'stale' };
    rerunOfRunId = action.previousRunId;
  }
  const repoId = row.project_repo_id as string;
  const prNumber = isRange ? 0 : Number(row.change_id);
  const baseRef = GitRefSchema.safeParse(row.base_branch);
  const range = isRange
    ? PrReviewRunRangeSchema.safeParse({
        branch: row.base_branch,
        baseSha: row.range_base_sha ?? null,
        headSha: row.range_head_sha,
      })
    : undefined;
  if (range && !range.success) return { started: false, reason: 'not_eligible' };
  if (!Number.isInteger(prNumber) || (!isRange && prNumber <= 0) || !baseRef.success)
    return { started: false, reason: 'not_eligible' };
  // the gate again, right before the round goes out
  const gate = await reviewerGate(tx, repoId);
  if (gate.state !== 'ready')
    return { started: false, reason: 'not_ready', detail: 'reviewer_token_missing' };
  const reviewers = await reviewersFor(tx, input.projectId);
  const pair = reviewers.length > 1;
  const pick = await pickReviewerWorkstation(tx, gate, {
    ignoreBusy: !input.enforceConcurrency,
    capabilities: [
      PR_REVIEW_CAPABILITY,
      ...(pair ? [PR_REVIEW_PAIR_CAPABILITY] : []),
      // a range posts a commit comment (the follow-up runner's poster) and needs the range checkout
      ...(followUp || isRange ? [PR_REVIEW_FOLLOWUP_CAPABILITY] : []),
      ...(isRange ? [PR_REVIEW_RANGE_CAPABILITY] : []),
    ],
    slots: reviewers.length,
  });
  if ('blocked' in pick) return { started: false, reason: 'not_ready', detail: pick.blocked };
  if ('busy' in pick) return { started: false, reason: 'concurrency' };
  if (input.enforceConcurrency) {
    const busyRepo = await one(
      tx,
      `SELECT count(*)::int AS n FROM pr_review_rounds x JOIN pr_reviews p2 ON p2.id = x.pr_review_id
        WHERE p2.project_repo_id=$1 AND x.state='running'
          AND EXISTS (SELECT 1 FROM pr_review_runs r WHERE r.round_id = x.id AND r.state='running')`,
      [repoId],
    );
    if (Number(busyRepo?.n ?? 0) >= MAX_RUNNING_PER_REPO) return { started: false, reason: 'concurrency' };
  }
  const org = await one(tx, 'SELECT org_id FROM projects WHERE id=$1', [input.projectId]);
  if (!org) return { started: false, reason: 'gone' };
  // the linked card goes only to a runner that takes it (the run payload is strict: an older runner would refuse it)
  const intent = await one(
    tx,
    'SELECT 1 FROM workstation_capabilities WHERE workstation_id=$1 AND $2 = ANY (capabilities)',
    [pick.id, PR_REVIEW_INTENT_CAPABILITY],
  );
  // the card link needs the provider's facts (fork status, base visibility); unknown ones link nothing (GWP-517)
  const visibility = PrRepoVisibilitySchema.safeParse(row.repo_visibility);
  const workItem =
    intent && !isRange
      ? await reviewWorkItemFor(
          tx,
          input.projectId,
          {
            url: String(row.url ?? ''),
            title: String(row.title ?? ''),
            headBranch: String(row.head_branch ?? ''),
            crossRepo: typeof row.cross_repo === 'boolean' ? row.cross_repo : null,
            visibility: visibility.success ? visibility.data : null,
          },
          (m) => ctx.log.info({ prReviewId: input.prReviewId }, m),
        )
      : undefined;
  // the repository's model and effort (first reviewer only); effort only to a runner that takes it (strict payload)
  const repoSettings = await loadPrReviewRepoSettings(tx, repoId);
  const takesEffort = await one(
    tx,
    'SELECT 1 FROM workstation_capabilities WHERE workstation_id=$1 AND $2 = ANY (capabilities)',
    [pick.id, PR_REVIEW_SETTINGS_CAPABILITY],
  );
  const scope = projectScope(org.org_id as string, input.projectId);
  const at = now.toISOString();
  // a round of one is its run: the posting id (and marker) is the run id, as before rounds. A pair gets an id of its own.
  const soloRunId = pair ? undefined : randomUUID();
  const roundId = soloRunId ?? randomUUID();
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [
    {
      type: 'PrReviewRoundStarted',
      payload: {
        projectId: input.projectId,
        prReviewId: input.prReviewId,
        roundId,
        reviewers,
        trigger: input.trigger,
        requestedBy: input.requestedBy,
        workstationId: pick.id,
        ...(previous ? { followUpOfRoundId: previous.roundId, sinceSha: previous.headSha } : {}),
        at,
      },
    },
  ];
  const runs = reviewers.map((reviewer) => {
    const model = reviewerModelFor(reviewer, repoSettings);
    const effort = takesEffort && model.effort ? model.effort : undefined;
    const runId = soloRunId ?? randomUUID();
    events.push({
      type: 'PrReviewRunStarted',
      payload: {
        projectId: input.projectId,
        repoId,
        prReviewId: input.prReviewId,
        runId,
        roundId,
        reviewer,
        runtime: model.runtime,
        model: model.model,
        ...(effort ? { effort } : {}),
        workstationId: pick.id,
        timeoutMs: PR_REVIEW_TIMEOUT_MS,
        trigger: input.trigger,
        requestedBy: input.requestedBy,
        rerunOfRunId,
        at,
      },
    });
    return {
      runId,
      payload: PrReviewRunPayloadSchema.parse({
        runId,
        projectId: input.projectId,
        prReviewId: input.prReviewId,
        projectRepoId: repoId,
        remoteUrlNormalized: row.remote_url_normalized,
        prNumber,
        baseRef: baseRef.data,
        ...(range?.success ? { range: range.data } : {}),
        title: String(row.title).slice(0, 300),
        reviewer,
        runtime: model.runtime,
        model: model.model,
        ...(effort ? { effort } : {}),
        timeoutMs: PR_REVIEW_TIMEOUT_MS,
        ...(previous ? { previous } : {}),
        ...(workItem ? { workItem } : {}),
      }),
    };
  });
  await ctx.store.append(
    events.map((event) => ({
      streamId: streamId.project(input.projectId),
      event: event as never,
      actor: SYSTEM_ACTOR,
      scope,
    })),
    { tx },
  );
  const postAs = await postAsFieldFor(tx, input.projectId, pick.id, { write: false });
  for (const r of runs)
    await enqueueRunnerCommand(
      tx,
      pick.id,
      'pr_review.run',
      { ...r.payload, ...postAs },
      new Date(now.getTime() + PR_REVIEW_TIMEOUT_MS + RUN_GRACE_MS),
    );
  return { started: true, target: pick.id, roundId, runIds: runs.map((r) => r.runId) };
}

/**
 * The last posted round of a pull request, the head it reviewed and every posted finding of the pull request that is
 * still open (all rounds, oldest first, at most 50), as E1..En. Undefined when nothing was posted yet.
 */
export async function previousRound(db: Queryable, prReviewId: string): Promise<PreviousRound | undefined> {
  const last = await one(
    db,
    `SELECT x.id, COALESCE(x.head_sha, (SELECT r.head_sha FROM pr_review_runs r WHERE r.round_id = x.id
                                          AND r.head_sha IS NOT NULL LIMIT 1)) AS head_sha
       FROM pr_review_rounds x
      WHERE x.pr_review_id=$1 AND x.state='posted'
      ORDER BY x.posted_at DESC NULLS LAST, x.started_at DESC LIMIT 1`,
    [prReviewId],
  );
  if (!last || typeof last.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(last.head_sha)) return undefined;
  const open = await rows(
    db,
    `SELECT f.id, f.path, f.line, f.kind, f.severity, f.title, f.body, f.comment_id
       FROM pr_review_findings f JOIN pr_review_runs r ON r.id = f.run_id
      WHERE f.pr_review_id=$1 AND f.posted AND f.status='open' AND f.disposition='posted'
      ORDER BY r.started_at, f.rank NULLS LAST, f.idx
      LIMIT 50`,
    [prReviewId],
  );
  return {
    roundId: last.id as string,
    headSha: last.head_sha,
    findings: open.map((f, i) => ({
      findingId: f.id as string,
      ref: `E${i + 1}`,
      path: String(f.path).slice(0, 500),
      line: f.line === null ? null : Number(f.line),
      kind: (f.kind ?? 'defect') as PreviousRound['findings'][number]['kind'],
      severity: f.severity as 'high' | 'medium' | 'low',
      title: String(f.title).slice(0, 200),
      body: String(f.body).slice(0, 4000),
      commentId: f.comment_id === null || f.comment_id === undefined ? null : Number(f.comment_id),
    })),
  };
}
