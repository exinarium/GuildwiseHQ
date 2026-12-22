import { randomUUID } from 'node:crypto';
import {
  applyRepoFindingsPolicy,
  autoReviewsLeft,
  effectivePrReviewRepoSettings,
  type FindingDisposition,
  type FindingKind,
  findingLabel,
  type HeldBackFindingsResponse,
  type HouseRulesUsed,
  HouseRulesUsedSchema,
  type MergeInput,
  mergeFindings,
  normaliseKind,
  type OrgRole,
  PR_REVIEW_DAILY_CAP_DEFAULT,
  PR_REVIEW_FOLLOWUP_CAPABILITY,
  PR_REVIEW_TIMEOUT_MS,
  type PrReviewDto,
  type PrReviewer,
  type PrReviewFinding,
  type PrReviewManualAction,
  type PrReviewPostPayload,
  PrReviewPostResultSchema,
  PrReviewRunPayloadSchema,
  PrReviewRunResultSchema,
  type PrReviewRunState,
  type PrReviewState,
  type PrReviewTriggerRequest,
  prReviewMarker,
  rangeChangeId,
  rangeTitle,
  type ReviewAssessment,
  ReviewAssessmentSchema,
  renderReviewBody,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { conflict, notFound } from '../errors.ts';
import {
  type AdvisoryFinding,
  buildAdvisoryPost,
  buildCommitRangePost,
  repeatsOfEarlier,
} from '../review/advisory-post.ts';
import { manualReviewAction } from '../review/manual-action.ts';
import { mayStart } from '../review/may-start.ts';
import { loadPrReviewRepoSettings, loadPrReviewSettingsOfPr } from '../review/repo-settings.ts';
import {
  linkQueuedRequestsToRound,
  listQueuedRequests,
  settleEndedRequests,
  skipRequest,
} from '../review/requests.ts';
import { reviewerTokenStates } from '../review/reviewer-gate.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { postAsFieldFor } from './commit-as.ts';
import { projectScope, SYSTEM_ACTOR } from './common.ts';
import { ownerPendingOf } from './owner-pending.ts';
import { PR_REVIEW_POLL_SQL } from './pr-only.ts';
import { applyReplayRunResult, timeOutReplayRun } from './pr-replays.ts';
import { autoReviewsUsed, prReviewQueue, requireSpendOwner, reviewDayFor } from './pr-review-cap.ts';
import { RUN_GRACE_MS, type StartResult, startPrReviewRound } from './pr-review-rounds.ts';
import { loadSizeContext, onPrReviewTimedOut, resolveTimedOutTwice, verdictOf } from './pr-size-check.ts';

/**
 * The first reviewer on PR-only pull requests. The server decides WHEN a run starts and is the only party that starts a
 * post, and only for a completed run. A run that times out or fails writes one event and nothing else: the pull request
 * stays `not_reviewed`, nothing is posted, nothing is restarted by itself, and no card, shift or transition is touched.
 */

export { RUN_GRACE_MS, type StartResult, startPrReviewRound };
/** A round whose post did not answer within this time is failed at the post stage. */
export const POST_WAIT_MS = 15 * 60_000;
/** GitHub refuses a review body over 65,536 characters. */
const BODY_LIMIT = 60_000;

const scopeOf = (orgId: string, projectId: string) => projectScope(orgId, projectId);

async function orgOf(db: Queryable, projectId: string): Promise<string | undefined> {
  return (await one(db, 'SELECT org_id FROM projects WHERE id=$1', [projectId]))?.org_id as
    | string
    | undefined;
}

// ---- dispatch ----------------------------------------------------------------------------------------------------

export { mayStart };

/**
 * The scheduler pass: for each active project with a PR-only repository, starts the first reviewer on the pull
 * requests of the project's queue that fall inside today's admission window (`prReviewQueue`: the oldest `cap - used`
 * that have a ready reviewer). Pull requests past the cap wait for a following day. One run per pull request: a
 * timed-out or model-error pull request is not started again by itself (the owner re-runs it by hand).
 */
export async function dispatchPrReviews(ctx: Ctx): Promise<number> {
  const projects = await rows(
    ctx.pool,
    `SELECT DISTINCT p.id FROM project_repos r JOIN projects p ON p.id = r.project_id
       JOIN organizations o ON o.id = p.org_id
      WHERE (r.pr_only OR ${PR_REVIEW_POLL_SQL} OR EXISTS (SELECT 1 FROM pr_review_requests q
                                   WHERE q.project_repo_id = r.id AND q.state IN ('queued','started')))
        AND r.removed_at IS NULL AND p.status='active' AND NOT COALESCE(o.simulation, false)`,
  );
  let started = 0;
  for (const p of projects) {
    const targets = await dispatchProject(ctx, p.id as string).catch((err) => {
      ctx.log.error({ err, projectId: p.id }, 'starting pull request reviews failed');
      return [] as string[];
    });
    started += targets.length;
    for (const target of new Set(targets))
      void Promise.resolve(ctx.services.gateway.deliverPending(target)).catch(() => undefined);
  }
  return started;
}

/**
 * The same pass for one project, now (a webhook-driven list, a step or a schedule asked for a review): the review starts
 * within seconds instead of on the next tick. The tick stays as the safety net. Returns the rounds started.
 */
export async function dispatchProjectNow(ctx: Ctx, projectId: string): Promise<number> {
  const targets = await dispatchProject(ctx, projectId).catch((err) => {
    ctx.log.error({ err, projectId }, 'starting pull request reviews failed');
    return [] as string[];
  });
  for (const target of new Set(targets))
    void Promise.resolve(ctx.services.gateway.deliverPending(target)).catch(() => undefined);
  return targets.length;
}

/** One project, one transaction: the project row lock keeps two passes (or a pass and a manual trigger) from both using the last slot. */
async function dispatchProject(ctx: Ctx, projectId: string): Promise<string[]> {
  return withAppendTx(ctx.pool, async (tx) => {
    await one(tx, 'SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
    const now = ctx.clock.now();
    // requests whose round finished end first, so a follow-up of the same pull request may start below
    await settleEndedRequests(tx, projectId, now);
    const queue = await prReviewQueue(tx, ctx, projectId);
    const targets: string[] = [];
    for (const item of queue.items) {
      if (item.slot !== 'today') continue; // later and blocked ones never start: this is the cap
      const r = await startPrReviewRound(ctx, tx, {
        projectId,
        prReviewId: item.prReviewId,
        trigger: 'auto',
        requestedBy: null,
        enforceConcurrency: true,
      });
      if (r.started) {
        targets.push(r.target);
        await linkQueuedRequestsToRound(tx, item.prReviewId, r.roundId, now);
      } // not started (concurrency): keeps its place in the window
    }
    // range requests first get their subject (a merged pull request, or a range subject row)
    await resolveRangeSubjects(ctx, tx, projectId, now);
    targets.push(...(await startQueuedFollowUps(ctx, tx, projectId, now)));
    targets.push(...(await startQueuedRanges(ctx, tx, projectId, now)));
    return targets;
  });
}

/**
 * The queued follow-up requests (an updated pull request): a follow-up round on the new commits, inside the same
 * daily cap as the first reviews (an automatic request counts; a manual one never does). A request that cannot start
 * for good (closed, never posted, gone) is skipped with the reason; one that waits (concurrency, no workstation)
 * stays queued.
 */
async function startQueuedFollowUps(ctx: Ctx, tx: Tx, projectId: string, now: Date): Promise<string[]> {
  const queued = (await listQueuedRequests(tx, projectId)).filter((q) => q.followUp && q.prReviewId);
  if (!queued.length) return [];
  const project = await one(tx, 'SELECT org_id, pr_review_daily_cap FROM projects WHERE id=$1', [projectId]);
  const cap = Number(project?.pr_review_daily_cap ?? PR_REVIEW_DAILY_CAP_DEFAULT);
  const day = await reviewDayFor(tx, project?.org_id as string, now);
  let left = autoReviewsLeft(await autoReviewsUsed(tx, projectId, day), cap);
  const targets: string[] = [];
  for (const q of queued) {
    const prReviewId = q.prReviewId as string;
    if (q.capClass === 'auto' && left <= 0) continue; // past the cap: waits for a following day
    const r = await startPrReviewRound(ctx, tx, {
      projectId,
      prReviewId,
      trigger: q.capClass,
      requestedBy: null,
      enforceConcurrency: q.capClass === 'auto',
      followUp: true,
    });
    if (r.started) {
      targets.push(r.target);
      if (q.capClass === 'auto') left--;
      await linkQueuedRequestsToRound(tx, prReviewId, r.roundId, now);
      continue;
    }
    if (r.reason === 'gone' || r.reason === 'closed' || r.reason === 'not_eligible')
      await skipRequest(
        tx,
        q.id,
        r.reason === 'not_eligible' ? 'no posted review to follow up' : r.reason,
        now,
      );
  }
  return targets;
}

/**
 * A queued commit range request (a merge, a step, a schedule) gets its subject: the open pull request the merge came
 * from when one is recorded (reviewed as that pull request: a follow-up when it was reviewed), otherwise a range subject
 * row (`PrReviewRangeRecorded`), reviewed once and posted as a commit comment on the head.
 */
export async function resolveRangeSubjects(ctx: Ctx, tx: Tx, projectId: string, now: Date): Promise<number> {
  const open = (await listQueuedRequests(tx, projectId)).filter(
    (q) => q.target.kind === 'commit_range' && !q.prReviewId,
  );
  let n = 0;
  for (const q of open) {
    if (q.target.kind !== 'commit_range') continue;
    const t = q.target;
    if (t.mergedPr !== null) {
      const pr = await one(
        tx,
        `SELECT id, review_state FROM pr_reviews
          WHERE project_repo_id=$1 AND change_id=$2 AND subject_kind='pull_request' AND closed_at IS NULL`,
        [q.repoId, String(t.mergedPr)],
      );
      if (pr) {
        await exec(tx, 'UPDATE pr_review_requests SET pr_review_id=$2, follow_up=$3 WHERE id=$1', [
          q.id,
          pr.id,
          pr.review_state === 'reviewed',
        ]);
        n++;
        continue;
      }
    }
    const changeId = rangeChangeId(t.branch, t.headSha);
    let subject = await one(tx, 'SELECT id FROM pr_reviews WHERE project_repo_id=$1 AND change_id=$2', [
      q.repoId,
      changeId,
    ]);
    if (!subject) {
      const repo = await one(
        tx,
        'SELECT r.remote_url_normalized, p.org_id FROM project_repos r JOIN projects p ON p.id = r.project_id WHERE r.id=$1',
        [q.repoId],
      );
      if (!repo) {
        await skipRequest(tx, q.id, 'gone', now);
        continue;
      }
      const prReviewId = randomUUID();
      await ctx.store.append(
        [
          {
            streamId: streamId.project(projectId),
            event: {
              type: 'PrReviewRangeRecorded',
              payload: {
                projectId,
                repoId: q.repoId,
                prReviewId,
                branch: t.branch,
                baseSha: t.baseSha,
                headSha: t.headSha,
                mergedPr: t.mergedPr,
                title: rangeTitle(q.source, t.branch, t.baseSha, t.headSha),
                url: commitUrlOf(repo.remote_url_normalized as string, t.headSha),
                at: now.toISOString(),
              },
            },
            actor: SYSTEM_ACTOR,
            scope: projectScope(repo.org_id as string, projectId),
          },
        ],
        { tx },
      );
      subject = { id: prReviewId };
    }
    await exec(tx, 'UPDATE pr_review_requests SET pr_review_id=$2, follow_up=false WHERE id=$1', [
      q.id,
      subject.id,
    ]);
    n++;
  }
  return n;
}

/** The web address of a commit on GitHub (empty for another host: the subject row still works without it). */
export function commitUrlOf(remoteUrlNormalized: string, sha: string): string {
  const m = /^github\.com\/([^/\s]+)\/([^/\s]+)$/.exec(remoteUrlNormalized);
  return m ? `https://github.com/${m[1]}/${m[2]}/commit/${sha}` : '';
}

/**
 * The queued requests on a range subject: one round each, inside the same daily cap as the other automatic reviews
 * (a step, a merge and a schedule count; a manual one never does). One that cannot start for good is skipped with the
 * reason; one that waits (concurrency, no range-capable workstation) stays queued.
 */
async function startQueuedRanges(ctx: Ctx, tx: Tx, projectId: string, now: Date): Promise<string[]> {
  const queued = (await listQueuedRequests(tx, projectId)).filter(
    (q) => q.target.kind === 'commit_range' && q.prReviewId && !q.followUp,
  );
  if (!queued.length) return [];
  const project = await one(tx, 'SELECT org_id, pr_review_daily_cap FROM projects WHERE id=$1', [projectId]);
  const cap = Number(project?.pr_review_daily_cap ?? PR_REVIEW_DAILY_CAP_DEFAULT);
  const day = await reviewDayFor(tx, project?.org_id as string, now);
  let left = autoReviewsLeft(await autoReviewsUsed(tx, projectId, day), cap);
  const targets: string[] = [];
  for (const q of queued) {
    const prReviewId = q.prReviewId as string;
    const subject = await one(tx, 'SELECT subject_kind FROM pr_reviews WHERE id=$1', [prReviewId]);
    // a merge linked to its open pull request is started by the pull request passes
    if (subject?.subject_kind !== 'commit_range') continue;
    if (q.capClass === 'auto' && left <= 0) continue; // past the cap: waits for a following day
    const r = await startPrReviewRound(ctx, tx, {
      projectId,
      prReviewId,
      trigger: q.capClass,
      requestedBy: null,
      enforceConcurrency: q.capClass === 'auto',
    });
    if (r.started) {
      targets.push(r.target);
      if (q.capClass === 'auto') left--;
      await linkQueuedRequestsToRound(tx, prReviewId, r.roundId, now);
      continue;
    }
    if (r.reason === 'gone' || r.reason === 'closed' || r.reason === 'not_eligible')
      await skipRequest(tx, q.id, r.reason === 'not_eligible' ? 'already reviewed' : r.reason, now);
  }
  return targets;
}

/**
 * The owner starts a review by hand. It goes past the daily cap and the concurrency limits and is never counted
 * toward the cap (the owner decides extra spend). Only the project Owner or an organization Owner/Admin.
 */
export async function triggerPrReview(
  ctx: Ctx,
  user: { id: string },
  org: { id: string; role: OrgRole | null },
  projectId: string,
  prReviewId: string,
  req: PrReviewTriggerRequest = {},
): Promise<PrReviewDto> {
  let target: string | undefined;
  await withAppendTx(ctx.pool, async (tx) => {
    await requireSpendOwner(tx, user, org, projectId);
    await one(tx, 'SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
    // the repository's settings may turn reviews by hand off
    const settings = effectivePrReviewRepoSettings(await loadPrReviewSettingsOfPr(tx, prReviewId));
    if (!settings.triggers.manual)
      throw conflict('trigger_off', 'Manual reviews are turned off for this repository');
    const r = await startPrReviewRound(ctx, tx, {
      projectId,
      prReviewId,
      trigger: 'manual',
      requestedBy: user.id,
      enforceConcurrency: false,
      expectedPreviousRunId: req.previousRunId,
      // a reviewed pull request is reviewed again on its new commits only
      followUp: true,
    });
    if (r.started) {
      target = r.target;
      // a queued request of this pull request (opened, updated) is answered by this round
      await linkQueuedRequestsToRound(tx, prReviewId, r.roundId, ctx.clock.now());
      // the owner acted on a "timed out twice" item by re-running: it stops waiting for them
      await resolveTimedOutTwice(ctx, tx, prReviewId, 'owner_acted', user.id);
      return;
    }
    if (r.reason === 'gone') throw notFound('pull request not found');
    if (r.reason === 'closed') throw conflict('pr_closed', 'this pull request is closed');
    if (r.reason === 'stale')
      throw conflict(
        'stale_action',
        'This pull request changed since the page loaded. Refresh and try again.',
      );
    if (r.reason === 'running') throw conflict('review_running', 'a review of this pull request is running');
    if (r.reason === 'not_ready')
      throw conflict('reviewer_not_ready', 'no reviewer workstation is ready for this repository', {
        reason: r.detail,
      });
    throw conflict('not_reviewable', 'this pull request cannot be reviewed now');
  });
  if (target) void Promise.resolve(ctx.services.gateway.deliverPending(target)).catch(() => undefined);
  const list = await listPrReviews(ctx.pool, projectId, ctx, { canTrigger: true });
  const dto = list.find((p) => p.id === prReviewId);
  if (!dto) throw notFound('pull request not found');
  return dto;
}

// ---- the findings the review posts -----------------------------------------------------------------------------

type StoredFinding = PrReviewFinding & {
  findingId: string;
  rank?: number;
  disposition?: FindingDisposition;
};

/** The findings that go to the pull request: the posted ones (no disposition counts as posted). Held back and merged ones stay out. */
export function selectFindingsToPost<T extends { disposition?: FindingDisposition }>(findings: T[]): T[] {
  return findings.filter((f) => f.disposition === undefined || f.disposition === 'posted');
}

/**
 * What the runner posts for a completed run: one review. A finding is sent as an inline comment only when its line is
 * in the diff; any other finding has no `line`, so the poster puts it in the review body and cannot trigger the host's
 * refusal of the whole review. The text never names the model or the reviewer slot.
 */
export function buildReviewPost(
  run: {
    runId: string;
    summary: string;
    headSha: string;
    baseSha: string;
    /** The run's assessment; absent (an older runner): the body is the summary alone, as before. */
    assessment?: ReviewAssessment | null;
  },
  spec: {
    projectId: string;
    projectRepoId: string;
    remoteUrlNormalized: string;
    prNumber: number;
    baseRef: string;
  },
  findings: StoredFinding[],
): PrReviewPostPayload {
  const chosen = selectFindingsToPost(findings);
  const marker = prReviewMarker(run.runId);
  const summary = run.summary.trim() || (chosen.length || run.assessment ? '' : 'No findings.');
  const text = renderReviewBody({ summary, assessment: run.assessment ?? null }).slice(0, BODY_LIMIT - 1000);
  return {
    runId: run.runId,
    spec: {
      runId: run.runId,
      projectId: spec.projectId,
      projectRepoId: spec.projectRepoId,
      remoteUrlNormalized: spec.remoteUrlNormalized,
      prNumber: spec.prNumber,
      headSha: run.headSha,
      baseSha: run.baseSha,
      baseRef: spec.baseRef,
    },
    summary: text ? `${text}\n\n${marker}` : marker,
    findings: chosen.map((f) => ({
      findingId: f.findingId,
      finding: {
        path: f.path,
        ...(f.anchored && f.line ? { line: f.line, side: 'RIGHT' as const } : {}),
        title: findingLabel(f).slice(0, 200),
        body: (f.line && !f.anchored
          ? `Line ${f.line}, outside the changed lines.\n\n${f.body}`
          : f.body
        ).slice(0, 10_000),
      },
    })),
  };
}

// ---- results ---------------------------------------------------------------------------------------------------

/**
 * The only place a `pr_review.post` is enqueued. A replay run is offline and is never posted: this refuses it.
 */
export async function enqueueReviewPost(
  tx: Queryable,
  run: { replay_id?: unknown },
  workstationId: string,
  post: PrReviewPostPayload,
  expiresAt: Date,
): Promise<void> {
  if (run.replay_id) throw new Error('replay runs are never posted');
  const postAs = await postAsFieldFor(tx, post.spec.projectId, workstationId, { write: false });
  await enqueueRunnerCommand(tx, workstationId, 'pr_review.post', { ...post, ...postAs }, expiresAt);
}

type Emit = (type: string, payload: Record<string, unknown>) => Promise<unknown>;

function emitterFor(ctx: Ctx, tx: Tx, projectId: string, orgId: string): Emit {
  return (type, payload) =>
    ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: { type, payload } as never,
          actor: SYSTEM_ACTOR,
          scope: scopeOf(orgId, projectId),
        },
      ],
      { tx },
    );
}

/**
 * Ends a round that cannot be posted: one run timed out or failed, the heads differ, or the post did not finish. Nothing
 * is posted. Every partner run still running is cancelled (its pending command is dropped and the runner is told to
 * stop it). Returns the workstation to deliver the cancels to.
 */
async function endRound(
  tx: Tx,
  emit: Emit,
  round: Record<string, unknown>,
  end: {
    outcome: 'timed_out' | 'failed';
    causeRunId: string | null;
    code: string | null;
    partnerReason: 'partner_timeout' | 'partner_failed';
    at: string;
    now: Date;
  },
): Promise<string | undefined> {
  const roundId = round.id as string;
  const base = { projectId: round.project_id as string, prReviewId: round.pr_review_id as string, roundId };
  // a round of one ends with its run's own event (the projection of `PrReviewRunTimedOut`/`PrReviewRunFailed`)
  if ((round.reviewers as string[]).length > 1)
    await emit('PrReviewRoundEnded', {
      ...base,
      outcome: end.outcome,
      causeRunId: end.causeRunId,
      code: end.code,
      at: end.at,
    });
  let target: string | undefined;
  const partners = await rows(
    tx,
    `SELECT id, workstation_id FROM pr_review_runs WHERE round_id=$1 AND state='running' ORDER BY id`,
    [roundId],
  );
  for (const partner of partners) {
    await emit('PrReviewRunCancelled', {
      ...base,
      runId: partner.id,
      reason: end.partnerReason,
      at: end.at,
    });
    await exec(
      tx,
      `UPDATE runner_commands SET status='failed', last_error='superseded'
        WHERE type='pr_review.run' AND status='pending' AND payload->>'runId' = $1`,
      [partner.id],
    );
    if (partner.workstation_id) {
      target = partner.workstation_id as string;
      await enqueueRunnerCommand(
        tx,
        target,
        'pr_review.cancel',
        { runId: partner.id as string, reason: end.partnerReason },
        new Date(end.now.getTime() + PR_REVIEW_TIMEOUT_MS),
      );
    }
  }
  return target;
}

interface RoundFinding extends MergeInput {
  runId: string;
  kind: FindingKind;
  secondOpinion: boolean;
  secondOpinionReason: string | null;
}

/**
 * The last run of a round is in: the heads must agree, the findings of the runs are merged (duplicates combined), the
 * findings cap applies to the MERGED list, and one post goes out for the round (its id rides in the payload's `runId`).
 * A pair's review text is a neutral line written here, so neither model's summary shows who wrote what.
 * Returns the workstation to send the post to, or undefined when the round ended instead.
 */
async function mergeAndPostRound(
  ctx: Ctx,
  tx: Tx,
  emit: Emit,
  round: Record<string, unknown>,
  at: string,
  now: Date,
): Promise<string | undefined> {
  const roundId = round.id as string;
  const projectId = round.project_id as string;
  const prReviewId = round.pr_review_id as string;
  const runs = await rows(
    tx,
    `SELECT * FROM pr_review_runs WHERE round_id=$1 AND state='completed' ORDER BY reviewer, id`,
    [roundId],
  );
  const reviewers = round.reviewers as PrReviewer[];
  if (runs.length === 0 || runs.length !== reviewers.length) return undefined;
  if (new Set(runs.map((r) => r.head_sha)).size > 1) {
    await endRound(tx, emit, round, {
      outcome: 'failed',
      causeRunId: null,
      code: 'heads_differ',
      partnerReason: 'partner_failed',
      at,
      now,
    });
    return undefined;
  }
  const perRun: RoundFinding[][] = [];
  for (const run of runs) {
    const list = await rows(
      tx,
      `SELECT id, idx, path, line, anchored, severity, title, body, kind, second_opinion, second_opinion_reason
         FROM pr_review_findings WHERE run_id=$1 ORDER BY idx`,
      [run.id],
    );
    perRun.push(
      list.map((f) => ({
        id: f.id as string,
        runId: run.id as string,
        reviewer: run.reviewer as PrReviewer,
        idx: Number(f.idx),
        path: f.path as string,
        line: f.line === null ? null : Number(f.line),
        anchored: Boolean(f.anchored),
        severity: f.severity as 'high' | 'medium' | 'low',
        kind: normaliseKind(f.kind),
        title: f.title as string,
        body: f.body as string,
        secondOpinion: Boolean(f.second_opinion),
        secondOpinionReason: (f.second_opinion_reason as string | null) ?? null,
      })),
    );
  }
  // a follow-up round: the earlier open findings of the pull request (other rounds) and what the runs found fixed
  const followUpOf = (round.follow_up_of_round_id as string | null) ?? null;
  const earlier = followUpOf
    ? await rows(
        tx,
        `SELECT f.id, f.path, f.line, f.title, f.comment_id FROM pr_review_findings f
           JOIN pr_review_runs r ON r.id = f.run_id
          WHERE f.pr_review_id=$1 AND f.posted AND f.status='open' AND f.disposition='posted' AND r.round_id <> $2
          ORDER BY r.started_at, f.rank NULLS LAST, f.idx`,
        [prReviewId, roundId],
      )
    : [];
  const earlierList = earlier.map((e) => ({
    findingId: e.id as string,
    path: e.path as string,
    line: e.line === null ? null : Number(e.line),
    title: e.title as string,
    commentId: e.comment_id === null || e.comment_id === undefined ? null : Number(e.comment_id),
  }));
  const notes = new Map<string, string>();
  for (const run of runs)
    for (const r of (run.resolved as Array<{ findingId: string; note: string }> | null) ?? [])
      if (!notes.has(r.findingId)) notes.set(r.findingId, r.note);
  const closed = earlierList.filter((e) => notes.has(e.findingId));
  const stillOpen = earlierList.filter((e) => !notes.has(e.findingId));
  // a new finding that repeats an earlier open one is never posted again (it is merged into the earlier one)
  const repeats = repeatsOfEarlier(
    perRun.flat().map((f) => ({ findingId: f.id, path: f.path, line: f.line, title: f.title })),
    stillOpen,
  );
  const merged = mergeFindings(perRun.map((list) => list.filter((f) => !repeats.has(f.id))));
  const known = runs.map((r) => r.changed_lines).find((v) => v !== null && v !== undefined);
  let changedLines: number | null = known === undefined ? null : Number(known);
  if (changedLines === null && runs.length > 1) {
    const pr = await one(tx, 'SELECT changed_lines FROM pr_reviews WHERE id=$1', [prReviewId]);
    if (pr?.changed_lines !== null && pr?.changed_lines !== undefined)
      changedLines = Number(pr.changed_lines);
  }
  // the repository's kind filter and caps apply to the new findings only (closing earlier findings is never capped)
  const settings = await loadPrReviewSettingsOfPr(tx, prReviewId);
  const { cap, ordered: withReason } = applyRepoFindingsPolicy(
    merged.map((m) => ({ ...m.canonical, severity: m.severity, kind: m.kind })),
    changedLines,
    settings,
  );
  const ordered = withReason.map(({ heldReason: _reason, ...f }) => f);
  await emit('PrReviewRoundMerged', {
    projectId,
    prReviewId,
    roundId,
    changedLines,
    findingsCap: cap,
    findings: [
      ...ordered.map((o) => ({
        findingId: o.id,
        disposition: o.disposition,
        rank: o.rank,
        mergedInto: null,
        severity: o.severity,
        kind: o.kind,
      })),
      ...merged.flatMap((m) =>
        m.duplicates.map((d) => ({
          findingId: d.id,
          disposition: 'merged' as const,
          rank: null,
          mergedInto: m.canonical.id,
          severity: d.severity,
        })),
      ),
      ...perRun.flat().flatMap((f) => {
        const into = repeats.get(f.id);
        return into
          ? [
              {
                findingId: f.id,
                disposition: 'merged' as const,
                rank: null,
                mergedInto: into,
                severity: f.severity,
              },
            ]
          : [];
      }),
    ],
    at,
  });
  const first = runs[0] as Record<string, unknown>;
  const chosen = ordered.filter((o) => o.disposition === 'posted');
  const summary =
    runs.length === 1
      ? (first.summary as string)
      : chosen.length === 0
        ? 'Automated review: no findings.'
        : `Automated review: ${chosen.length} finding${chosen.length === 1 ? '' : 's'} posted.`;
  // the first completed run (reviewer order) that has an assessment; not attributed, so blind marking holds
  const withAssessment = runs.find((r) => r.assessment);
  const assessment = withAssessment ? ReviewAssessmentSchema.safeParse(withAssessment.assessment) : undefined;
  const spec = await one(
    tx,
    `SELECT r.remote_url_normalized, r.id AS repo_id, pr.change_id, pr.base_branch, pr.subject_kind
       FROM pr_reviews pr JOIN project_repos r ON r.id = pr.project_repo_id WHERE pr.id=$1`,
    [prReviewId],
  );
  if (!spec) return undefined;
  const postTo = round.workstation_id as string;
  const advisory = await one(
    tx,
    'SELECT 1 AS x FROM workstation_capabilities WHERE workstation_id=$1 AND $2 = ANY (capabilities)',
    [postTo, PR_REVIEW_FOLLOWUP_CAPABILITY],
  );
  const findingsToPost = ordered.map(
    (o): AdvisoryFinding => ({
      findingId: o.id,
      path: o.path,
      line: o.line,
      anchored: o.anchored,
      severity: o.severity,
      title: o.title,
      body: o.body,
      kind: o.kind,
      secondOpinion: o.secondOpinion,
      secondOpinionReason: o.secondOpinionReason,
      disposition: o.disposition,
    }),
  );
  if (spec.subject_kind === 'commit_range') {
    // a merged or requested commit range: one commit comment on its head (no pull request to review)
    const post = buildCommitRangePost(
      {
        roundId,
        summary: first.summary as string,
        headSha: first.head_sha as string,
        baseSha: first.base_sha as string,
        assessment: assessment?.success ? assessment.data : null,
      },
      {
        projectId,
        projectRepoId: spec.repo_id as string,
        remoteUrlNormalized: spec.remote_url_normalized as string,
        baseRef: spec.base_branch as string,
      },
      findingsToPost,
      { kinds: settings?.postedKinds, houseRules: houseRulesOf(runs) },
    );
    await enqueueReviewPost(tx, first, postTo, post, new Date(now.getTime() + POST_WAIT_MS));
    return postTo;
  }
  if (advisory) {
    const post = buildAdvisoryPost(
      {
        roundId,
        summary: first.summary as string,
        headSha: first.head_sha as string,
        baseSha: first.base_sha as string,
        assessment: assessment?.success ? assessment.data : null,
      },
      {
        projectId,
        projectRepoId: spec.repo_id as string,
        remoteUrlNormalized: spec.remote_url_normalized as string,
        prNumber: Number(spec.change_id),
        baseRef: spec.base_branch as string,
      },
      findingsToPost,
      followUpOf
        ? {
            sinceSha: (round.since_sha as string | null) ?? (first.head_sha as string),
            rewritten: runs.some((r) => r.follow_up_rewritten === true),
            stillOpen: stillOpen.length,
            closed: closed.map((c) => ({ ...c, note: notes.get(c.findingId) ?? '' })),
          }
        : undefined,
      { kinds: settings?.postedKinds, houseRules: houseRulesOf(runs) },
    );
    await enqueueReviewPost(tx, first, postTo, post, new Date(now.getTime() + POST_WAIT_MS));
    return postTo;
  }
  const post = buildReviewPost(
    {
      runId: roundId,
      summary,
      headSha: first.head_sha as string,
      baseSha: first.base_sha as string,
      assessment: assessment?.success ? assessment.data : null,
    },
    {
      projectId,
      projectRepoId: spec.repo_id as string,
      remoteUrlNormalized: spec.remote_url_normalized as string,
      prNumber: Number(spec.change_id),
      baseRef: spec.base_branch as string,
    },
    ordered.map((o) => ({
      findingId: o.id,
      path: o.path,
      line: o.line,
      anchored: o.anchored,
      severity: o.severity,
      kind: o.kind,
      title: o.title,
      body: o.body,
      rank: o.rank,
      disposition: o.disposition,
    })),
  );
  await enqueueReviewPost(tx, first, postTo, post, new Date(now.getTime() + POST_WAIT_MS));
  return postTo;
}

/**
 * `command.result` of `pr_review.run`. A result for a run that is no longer `running` (a duplicate after a requeue, an
 * answer after the server gave the run up, or a run cancelled because its partner failed) is ignored. A `completed` run
 * stores its findings and waits for its partner; the last run of the round merges and sends the one post to the same
 * workstation (it holds the token). A timeout or a failure ends the whole round: the partner is cancelled and nothing is
 * posted (the pull request stays `not_reviewed`). Lock order everywhere: the round row, then the run row.
 */
export async function applyPrReviewRunResult(
  ctx: Ctx,
  commandPayload: Record<string, unknown>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const payload = PrReviewRunPayloadSchema.safeParse(commandPayload);
  if (!payload.success) return;
  const p = payload.data;
  const parsed = PrReviewRunResultSchema.safeParse(result);
  const now = ctx.clock.now();
  const deliver = new Set<string>();
  await withAppendTx(ctx.pool, async (tx) => {
    const peek = await one(tx, 'SELECT round_id, replay_id FROM pr_review_runs WHERE id=$1', [p.runId]);
    const round =
      peek?.round_id && !peek.replay_id
        ? await one(tx, 'SELECT * FROM pr_review_rounds WHERE id=$1 FOR UPDATE', [peek.round_id])
        : undefined;
    const run = await one(tx, 'SELECT * FROM pr_review_runs WHERE id=$1 FOR UPDATE', [p.runId]);
    if (!run || run.state !== 'running') {
      ctx.log.info({ runId: p.runId }, 'ignored a pull request review result for a run that is not running');
      return;
    }
    // a replay run is offline: its result goes to the replay and never reaches the post below
    if (run.replay_id) {
      await applyReplayRunResult(ctx, tx, run, ok, parsed.success ? parsed.data : undefined, error);
      return;
    }
    if (!round) {
      ctx.log.warn({ runId: p.runId }, 'a pull request review result for a run without a round');
      return;
    }
    const orgId = await orgOf(tx, p.projectId);
    if (!orgId) return;
    const at = now.toISOString();
    const base = { projectId: p.projectId, prReviewId: p.prReviewId, runId: p.runId, at };
    const emit = emitterFor(ctx, tx, p.projectId, orgId);
    const end = async (
      outcome: 'timed_out' | 'failed',
      code: string,
      reason: 'partner_timeout' | 'partner_failed',
    ) => {
      if (round.state !== 'running') return;
      const t = await endRound(tx, emit, round, {
        outcome,
        causeRunId: p.runId,
        code,
        partnerReason: reason,
        at,
        now,
      });
      if (t) deliver.add(t);
    };
    const r = ok && parsed.success ? parsed.data : undefined;
    if (!r) {
      await emit('PrReviewRunFailed', {
        ...base,
        stage: 'run',
        code: 'error',
        error: (error ?? 'the workstation did not answer the review properly').slice(0, 400),
        retryable: true,
      });
      await end('failed', 'error', 'partner_failed');
      return;
    }
    if (r.outcome === 'timeout') {
      await emit('PrReviewRunTimedOut', { ...base, durationMs: r.durationMs, phase: r.phase, by: 'runner' });
      await end('timed_out', 'timeout', 'partner_timeout');
      // the size check decides what a timeout leads to (never a replay run: it branched off above)
      await onPrReviewTimedOut(ctx, tx, { ...run, state: 'timed_out' });
      return;
    }
    if (r.outcome === 'failed') {
      await emit('PrReviewRunFailed', {
        ...base,
        stage: 'run',
        code: r.code,
        error: r.error,
        retryable: r.retryable,
        durationMs: r.durationMs,
      });
      await end('failed', r.code, 'partner_failed');
      return;
    }
    // in a pair round the partner already found the head unchanged: this run ends unchanged too, nothing is posted
    if (round.state === 'unchanged') {
      await emit('PrReviewRunUnchanged', {
        ...base,
        roundId: round.id as string,
        headSha: (round.head_sha as string | null) ?? r.headSha,
        durationMs: r.durationMs,
      });
      return;
    }
    if (round.state !== 'running') return;
    if (r.outcome === 'unchanged') {
      // nothing new to review: no post, and the pull request stays reviewed
      await emit('PrReviewRunUnchanged', {
        ...base,
        roundId: round.id as string,
        headSha: r.headSha,
        durationMs: r.durationMs,
      });
      return;
    }
    // the cap is decided here, from the runner's line count (the round decides it again over the merged findings)
    const settings = await loadPrReviewRepoSettings(tx, p.projectRepoId);
    const { cap, ordered: withReason } = applyRepoFindingsPolicy(r.findings, r.changedLines, settings);
    const ordered = withReason.map(({ heldReason: _reason, ...f }) => f);
    if (r.changedLines === undefined)
      ctx.log.info({ runId: p.runId }, 'no changed-line count from the runner; findings cap 5');
    const findings = ordered.map((f) => ({ ...f, findingId: randomUUID() }));
    await emit('PrReviewRunCompleted', {
      ...base,
      changedLines: r.changedLines ?? null,
      findingsCap: cap,
      headSha: r.headSha,
      baseSha: r.baseSha,
      durationMs: r.durationMs,
      summary: r.summary,
      findings,
      ...(r.resolved?.length ? { resolved: r.resolved } : {}),
      ...(r.followUp ? { followUp: r.followUp } : {}),
      ...(r.assessment ? { assessment: r.assessment } : {}),
      ...(r.houseRules ? { houseRules: r.houseRules } : {}),
    });
    const waiting = await one(
      tx,
      `SELECT count(*)::int AS n FROM pr_review_runs WHERE round_id=$1 AND state='running'`,
      [round.id],
    );
    if (Number(waiting?.n ?? 0) > 0) return; // the partner is still working
    const postTo = await mergeAndPostRound(ctx, tx, emit, round, at, now);
    if (postTo) deliver.add(postTo);
  });
  for (const target of deliver)
    void Promise.resolve(ctx.services.gateway.deliverPending(target)).catch(() => undefined);
}

/**
 * `command.result` of `pr_review.post`. The payload's `runId` is the round id. The pull request becomes `reviewed` only
 * now, when the comments exist on the git host: also when the round had already been given up at the post stage (the
 * review is there). A failed post keeps it `not_reviewed` and keeps the error for the owner.
 */
export async function applyPrReviewPostResult(
  ctx: Ctx,
  commandPayload: Record<string, unknown>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const roundId = typeof commandPayload.runId === 'string' ? commandPayload.runId : '';
  const ids = Array.isArray(commandPayload.findings)
    ? (commandPayload.findings as Array<{ findingId?: unknown }>).flatMap((f) =>
        typeof f.findingId === 'string' ? [f.findingId] : [],
      )
    : [];
  const parsed = PrReviewPostResultSchema.safeParse(result);
  const now = ctx.clock.now();
  const at = now.toISOString();
  await withAppendTx(ctx.pool, async (tx) => {
    const round = await one(tx, 'SELECT * FROM pr_review_rounds WHERE id=$1 FOR UPDATE', [roundId]);
    if (!round) {
      ctx.log.warn({ roundId }, 'ignored a post result for a run that is not in a live round');
      return;
    }
    if (round.state === 'posted') return;
    const runs = await rows(
      tx,
      'SELECT * FROM pr_review_runs WHERE round_id=$1 ORDER BY reviewer, id FOR UPDATE',
      [roundId],
    );
    const first = runs[0];
    if (!first) return;
    const projectId = round.project_id as string;
    const orgId = await orgOf(tx, projectId);
    if (!orgId) return;
    const prReviewId = round.pr_review_id as string;
    const emit = emitterFor(ctx, tx, projectId, orgId);
    const r = ok && parsed.success ? parsed.data : undefined;
    if (r?.ok) {
      const reviewers = round.reviewers as PrReviewer[];
      await emit('PrReviewPosted', {
        projectId,
        prReviewId,
        runId: first.id,
        roundId,
        reviewers,
        reviewer: reviewers[0] ?? first.reviewer,
        reviewUrl: r.reviewUrl,
        postedFindingIds: ids,
        ...(typeof first.head_sha === 'string' ? { headSha: first.head_sha } : {}),
        ...(r.comments?.length ? { comments: r.comments.filter((c) => ids.includes(c.findingId)) } : {}),
        ...(round.follow_up_of_round_id ? { fixed: await fixedOfRound(tx, roundId, prReviewId) } : {}),
        at,
      });
      return;
    }
    if (round.state !== 'posting') return; // timed out or failed already: nothing more to say
    const code = r && !r.ok ? r.code : 'error';
    for (const run of runs.filter((x) => x.state === 'completed'))
      await emit('PrReviewRunFailed', {
        projectId,
        prReviewId,
        runId: run.id,
        at,
        stage: 'post',
        code,
        error: (r && !r.ok ? r.error : (error ?? 'the workstation did not answer the post properly')).slice(
          0,
          400,
        ),
        retryable: code === 'unreachable' || code === 'error',
      });
    if (runs.length > 1)
      await emit('PrReviewRoundEnded', {
        projectId,
        prReviewId,
        roundId,
        outcome: 'failed',
        causeRunId: null,
        code,
        at,
      });
  });
}

/** The earlier open findings of the pull request the round's runs found fixed, with the reviewer's note. */
async function fixedOfRound(
  tx: Queryable,
  roundId: string,
  prReviewId: string,
): Promise<Array<{ findingId: string; note: string }>> {
  const runs = await rows(tx, `SELECT resolved FROM pr_review_runs WHERE round_id=$1 ORDER BY reviewer, id`, [
    roundId,
  ]);
  const notes = new Map<string, string>();
  for (const run of runs)
    for (const r of (run.resolved as Array<{ findingId: string; note: string }> | null) ?? [])
      if (!notes.has(r.findingId)) notes.set(r.findingId, r.note.slice(0, 300));
  if (notes.size === 0) return [];
  const open = await rows(
    tx,
    `SELECT f.id FROM pr_review_findings f JOIN pr_review_runs r ON r.id = f.run_id
      WHERE f.pr_review_id=$1 AND f.id = ANY($2::uuid[]) AND f.status='open' AND f.posted AND r.round_id <> $3`,
    [prReviewId, [...notes.keys()], roundId],
  );
  return open.slice(0, 50).map((f) => ({ findingId: f.id as string, note: notes.get(f.id as string) ?? '' }));
}

// ---- backstop --------------------------------------------------------------------------------------------------

/**
 * The scheduler pass that gives up on lost work: a run still `running` past its limit plus a grace is timed out by the
 * server (its late answer is then ignored, and its round ends); a round whose post never answered fails at the post
 * stage. A run waiting for its partner is normal, not stale: only the round's post wait counts.
 */
export async function sweepStalePrReviewRuns(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now();
  const stale = await rows(
    ctx.pool,
    `SELECT id FROM pr_review_runs
      WHERE state='running' AND started_at + (timeout_ms + $1) * interval '1 millisecond' < $2
      ORDER BY replay_id NULLS LAST, started_at`,
    [RUN_GRACE_MS, now],
  );
  const deliver = new Set<string>();
  let n = 0;
  for (const s of stale) {
    const done = await withAppendTx(ctx.pool, async (tx) => {
      const peek = await one(tx, 'SELECT round_id, replay_id FROM pr_review_runs WHERE id=$1', [s.id]);
      const round =
        peek?.round_id && !peek.replay_id
          ? await one(tx, 'SELECT * FROM pr_review_rounds WHERE id=$1 FOR UPDATE', [peek.round_id])
          : undefined;
      const run = await one(tx, 'SELECT * FROM pr_review_runs WHERE id=$1 FOR UPDATE', [s.id]);
      if (!run || run.state !== 'running') return false;
      if (run.replay_id) {
        await timeOutReplayRun(ctx, tx, run);
        await exec(
          tx,
          `UPDATE runner_commands SET status='failed', last_error='superseded'
            WHERE type='pr_review.run' AND status IN ('pending','sent') AND payload->>'runId' = $1`,
          [run.id],
        );
        return true;
      }
      const projectId = run.project_id as string;
      const orgId = await orgOf(tx, projectId);
      if (!orgId) return false;
      const at = now.toISOString();
      const emit = emitterFor(ctx, tx, projectId, orgId);
      await emit('PrReviewRunTimedOut', {
        projectId,
        prReviewId: run.pr_review_id as string,
        runId: run.id as string,
        at,
        durationMs: Math.max(0, now.getTime() - new Date(run.started_at as string).getTime()),
        phase: 'review',
        by: 'server',
      });
      // the command may still wait for an offline workstation: it must not run later
      await exec(
        tx,
        `UPDATE runner_commands SET status='failed', last_error='superseded'
          WHERE type='pr_review.run' AND status IN ('pending','sent') AND payload->>'runId' = $1`,
        [run.id],
      );
      if (round && round.state === 'running') {
        const t = await endRound(tx, emit, round, {
          outcome: 'timed_out',
          causeRunId: run.id as string,
          code: 'timeout',
          partnerReason: 'partner_timeout',
          at,
          now,
        });
        if (t) deliver.add(t);
      }
      await onPrReviewTimedOut(ctx, tx, { ...run, state: 'timed_out' });
      return true;
    });
    if (done) n++;
  }
  const waiting = await rows(
    ctx.pool,
    `SELECT id FROM pr_review_rounds
      WHERE state='posting' AND posting_at + $1 * interval '1 millisecond' < $2`,
    [POST_WAIT_MS, now],
  );
  for (const w of waiting) {
    const done = await withAppendTx(ctx.pool, async (tx) => {
      const round = await one(tx, 'SELECT * FROM pr_review_rounds WHERE id=$1 FOR UPDATE', [w.id]);
      if (!round || round.state !== 'posting') return false;
      const projectId = round.project_id as string;
      const orgId = await orgOf(tx, projectId);
      if (!orgId) return false;
      const at = now.toISOString();
      const emit = emitterFor(ctx, tx, projectId, orgId);
      const runs = await rows(
        tx,
        `SELECT id FROM pr_review_runs WHERE round_id=$1 AND state='completed' ORDER BY reviewer, id FOR UPDATE`,
        [round.id],
      );
      for (const run of runs)
        await emit('PrReviewRunFailed', {
          projectId,
          prReviewId: round.pr_review_id as string,
          runId: run.id as string,
          at,
          stage: 'post',
          code: 'error',
          error: 'posting did not finish',
          retryable: false,
        });
      if (runs.length > 1)
        await emit('PrReviewRoundEnded', {
          projectId,
          prReviewId: round.pr_review_id as string,
          roundId: round.id as string,
          outcome: 'failed',
          causeRunId: null,
          code: 'post_unfinished',
          at,
        });
      // the post may still wait for an offline workstation: it must not run later
      await exec(
        tx,
        `UPDATE runner_commands SET status='failed', last_error='superseded'
          WHERE type='pr_review.post' AND status IN ('pending','sent') AND payload->>'runId' = $1`,
        [round.id],
      );
      return true;
    });
    if (done) n++;
  }
  for (const target of deliver)
    void Promise.resolve(ctx.services.gateway.deliverPending(target)).catch(() => undefined);
  return n;
}

// ---- what the owner sees ---------------------------------------------------------------------------------------

/**
 * Blind marking: the reviewer is withheld while the pull request has posted findings the owner has not marked. A pair
 * has no single reviewer: `reviewer` is null for it, and `reviewers` lists them once the owner may see them.
 */
function blindReviewer(l: Record<string, unknown>) {
  const unmarkedCount = Number(l.unmarked_count ?? 0);
  const reviewersHidden = unmarkedCount > 0;
  const all =
    (l.reviewed_by_all as PrReviewer[] | null) ?? (l.reviewed_by ? [l.reviewed_by as PrReviewer] : null);
  return {
    reviewer: reviewersHidden || (all?.length ?? 0) > 1 ? null : ((l.reviewed_by as 'first' | null) ?? null),
    reviewers: reviewersHidden ? null : all,
    reviewersHidden,
    unmarkedCount,
  };
}

function manualActionOf(l: Record<string, unknown>): PrReviewManualAction {
  const a = manualReviewAction({
    reviewState: l.review_state as PrReviewState,
    closed: Boolean(l.closed_at),
    prOnly: Boolean(l.pr_only),
    lastRun: l.round_id
      ? {
          id: l.round_id as string,
          state: l.round_state === 'posting' ? 'completed' : (l.round_state as PrReviewRunState),
        }
      : null,
  });
  return 'refused' in a ? null : a;
}

const ROUND_STATE: Record<string, PrReviewRunState> = {
  unchanged: 'unchanged',
  running: 'running',
  posting: 'completed',
  posted: 'posted',
  timed_out: 'timed_out',
  failed: 'failed',
};

/** The recorded pull requests of a project's live repositories with their latest review round, open ones first. */
export async function listPrReviews(
  db: Queryable,
  projectId: string,
  ctx?: Pick<Ctx, 'clock'>,
  viewer?: { canTrigger: boolean },
): Promise<PrReviewDto[]> {
  const queue = ctx ? await prReviewQueue(db, ctx, projectId) : undefined;
  const queued = new Map((queue?.items ?? []).map((q) => [q.prReviewId, q]));
  const list = await rows(
    db,
    `SELECT pr.id, pr.project_repo_id, pr.change_id, pr.url, pr.title, pr.author, pr.opened_at, pr.review_state,
            pr.reviewed_at, pr.reviewed_by, pr.reviewed_by_all, pr.closed_at, r.pr_only, r.remote_url_normalized, r.name,
            pr.attention, pr.split_reason, pr.split_at, pr.split_total, pr.split_budget, pr.split_unit, pr.split_members,
            nt.state AS notice_state, nt.posted_at AS notice_posted_at, nt.review_url AS notice_url, nt.error AS notice_error,
            rd.id AS round_id, rd.state AS round_state, rd.started_at, rd.finished_at, rd.end_code, rd.review_url,
            rd.trigger, rd.rerun_of_round_id, prev.started_at AS rerun_of_started_at, rd.held_back_count, rd.findings_cap, rd.changed_lines, rd.merged_count, rd.reviewers,
            rd.follow_up_of_round_id, rd.since_sha, rd.closed_count,
            (SELECT y.review_url FROM pr_review_rounds y WHERE y.pr_review_id = pr.id AND y.state = 'posted'
              AND y.review_url IS NOT NULL ORDER BY y.posted_at DESC NULLS LAST LIMIT 1) AS last_posted_review_url,
            (SELECT count(*)::int FROM pr_review_findings f WHERE f.pr_review_id = pr.id AND f.posted) AS all_posted_count,
            (SELECT count(*)::int FROM pr_review_findings f JOIN pr_review_runs x ON x.id = f.run_id
              WHERE x.round_id = rd.id AND f.posted AND f.second_opinion) AS second_opinion_count,
            (SELECT max(x.duration_ms) FROM pr_review_runs x WHERE x.round_id = rd.id) AS duration_ms,
            (SELECT max(x.timeout_ms) FROM pr_review_runs x WHERE x.round_id = rd.id) AS timeout_ms,
            (SELECT x.error FROM pr_review_runs x WHERE x.round_id = rd.id AND x.error IS NOT NULL
              ORDER BY x.finished_at DESC NULLS LAST LIMIT 1) AS error,
            (SELECT count(*)::int FROM pr_review_findings f JOIN pr_review_runs x ON x.id = f.run_id
              WHERE x.round_id = rd.id AND f.posted) AS posted_count,
            (SELECT count(*)::int FROM pr_review_findings f JOIN pr_review_runs x ON x.id = f.run_id
              WHERE x.round_id = rd.id AND f.disposition <> 'merged') AS findings_count,
            (SELECT count(*)::int FROM pr_review_findings f
               LEFT JOIN pr_review_finding_marks m ON m.finding_id = f.id
              WHERE f.pr_review_id = pr.id AND f.posted AND m.finding_id IS NULL) AS unmarked_count
       FROM pr_reviews pr
       JOIN project_repos r ON r.id = pr.project_repo_id AND r.removed_at IS NULL
       LEFT JOIN pr_review_rounds rd ON rd.id = (
              SELECT x.id FROM pr_review_rounds x WHERE x.pr_review_id = pr.id ORDER BY x.started_at DESC LIMIT 1)
       LEFT JOIN pr_review_rounds prev ON prev.id = rd.rerun_of_round_id
       LEFT JOIN pr_split_notices nt ON nt.id = (
              SELECT y.id FROM pr_split_notices y WHERE y.pr_review_id = pr.id ORDER BY y.created_at DESC LIMIT 1)
      WHERE pr.project_id=$1 AND pr.subject_kind='pull_request'
      ORDER BY (pr.closed_at IS NULL) DESC, pr.opened_at DESC, pr.change_id DESC
      LIMIT 200`,
    [projectId],
  );
  const roundIds = list.flatMap((l) => (l.round_id ? [l.round_id as string] : []));
  const runList = roundIds.length
    ? await rows(
        db,
        `SELECT round_id, state, duration_ms, reviewer, model FROM pr_review_runs
          WHERE round_id = ANY($1::uuid[]) ORDER BY started_at, reviewer`,
        [roundIds],
      )
    : [];
  const tokens = await reviewerTokenStates(db, [...new Set(list.map((l) => l.project_repo_id as string))]);
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  // the live size check result: one read of the stored open list per repository
  const sizes = new Map<string, Awaited<ReturnType<typeof loadSizeContext>>>();
  for (const repoId of new Set(list.filter((l) => !l.closed_at).map((l) => l.project_repo_id as string)))
    sizes.set(repoId, await loadSizeContext(db, projectId, repoId));
  const reminders = new Map<string, { dueAt: string; remindedAt: string | null }>();
  for (const l of list)
    if (l.attention === 'timed_out_twice') {
      const t = await ownerPendingOf(db, 'second_timeout', l.id as string);
      if (t?.status === 'open') reminders.set(l.id as string, { dueAt: t.dueAt, remindedAt: t.remindedAt });
    }
  // the size exception that is open or approved, per pull request (as the pull request or a member of its chain)
  const exceptions = await rows(
    db,
    `SELECT id, state, due_at, size, pr_review_id, chain_pr_review_ids FROM pr_size_exceptions
      WHERE project_id=$1 AND state IN ('pending','approved') ORDER BY requested_at`,
    [projectId],
  );
  const exceptionOf = (prId: string): PrReviewDto['sizeException'] => {
    const e = exceptions.filter(
      (x) => x.pr_review_id === prId || (x.chain_pr_review_ids as string[]).includes(prId),
    );
    const last = e.at(-1);
    return last
      ? {
          id: last.id as string,
          state: last.state as 'pending' | 'approved',
          dueAt: new Date(last.due_at as string).toISOString(),
          size: Number(last.size),
        }
      : null;
  };
  const sizeOf = (l: Record<string, unknown>): PrReviewDto['size'] => {
    const ctx2 = sizes.get(l.project_repo_id as string);
    if (!ctx2 || l.closed_at || l.review_state === 'reviewed') return null;
    const v = verdictOf(ctx2, l.change_id as string);
    if (v.state === 'inactive') return { state: 'inactive', reason: v.reason };
    if (v.state === 'unknown') return { state: 'unknown', reason: v.reason };
    return {
      state: v.state,
      total: v.total,
      budget: v.budget,
      unit: v.unit,
      members: v.members,
      complete: v.complete,
    };
  };
  return list.map((l) => {
    const blind = blindReviewer(l);
    // nothing was posted by a round that timed out or failed: nothing is blind, the owner sees which run failed
    const open = l.round_state === 'timed_out' || l.round_state === 'failed';
    const hide = blind.reviewersHidden && !open;
    const runs = runList
      .filter((x) => x.round_id === l.round_id)
      .map((x) => ({
        state: x.state as PrReviewRunState,
        durationMs: x.duration_ms === null ? null : Number(x.duration_ms),
        reviewer: hide ? null : (x.reviewer as PrReviewer),
        model: hide ? null : (x.model as string),
      }));
    return {
      ...blind,
      id: l.id as string,
      repoId: l.project_repo_id as string,
      repoName: l.name as string,
      changeId: l.change_id as string,
      url: l.url as string,
      title: l.title as string,
      author: (l.author as string | null) ?? null,
      openedAt: iso(l.opened_at) as string,
      state: l.review_state as PrReviewState,
      reviewedAt: iso(l.reviewed_at),
      size: sizeOf(l),
      sizeException: exceptionOf(l.id as string),
      split:
        l.review_state === 'needs_split'
          ? {
              reason: (l.split_reason as string | null) ?? 'over_budget',
              total: l.split_total === null ? null : Number(l.split_total),
              budget: l.split_budget === null ? null : Number(l.split_budget),
              unit: (l.split_unit as 'changed_lines' | 'changed_files' | null) ?? null,
              members: (l.split_members as Array<{ changeId: string; size: number }> | null) ?? [],
              at: iso(l.split_at),
              notice: l.notice_state
                ? {
                    state: l.notice_state as 'pending' | 'queued' | 'posted' | 'failed',
                    postedAt: iso(l.notice_posted_at),
                    url: (l.notice_url as string | null) ?? null,
                    error: (l.notice_error as string | null) ?? null,
                  }
                : null,
            }
          : null,
      attention: l.attention === 'timed_out_twice' ? ('timed_out_twice' as const) : null,
      reminder: reminders.get(l.id as string) ?? null,
      reviewerToken: tokens.get(l.project_repo_id as string) ?? null,
      queuePosition: queued.get(l.id as string)?.position ?? null,
      queueSlot: queued.get(l.id as string)?.slot ?? null,
      manualAction: viewer?.canTrigger ? manualActionOf(l) : null,
      lastRun: l.round_state
        ? {
            state: ROUND_STATE[l.round_state as string] ?? 'failed',
            startedAt: iso(l.started_at) as string,
            finishedAt: iso(l.finished_at),
            durationMs: l.duration_ms === null ? null : Number(l.duration_ms),
            timeoutMs: Number(l.timeout_ms),
            error: (l.error as string | null) ?? null,
            code: (l.end_code as string | null) ?? null,
            postedCount: Number(l.posted_count ?? 0),
            reviewUrl: (l.review_url as string | null) ?? null,
            trigger: (l.trigger as 'auto' | 'manual' | null) ?? 'auto',
            rerunOf: l.rerun_of_round_id
              ? { runId: l.rerun_of_round_id as string, startedAt: iso(l.rerun_of_started_at) ?? '' }
              : null,
            findingsCount: Number(l.findings_count ?? 0),
            heldBackCount: Number(l.held_back_count ?? 0),
            findingsCap:
              l.findings_cap === null || l.findings_cap === undefined ? null : Number(l.findings_cap),
            changedLines:
              l.changed_lines === null || l.changed_lines === undefined ? null : Number(l.changed_lines),
            runCount: ((l.reviewers as string[] | null) ?? []).length || runs.length,
            mergedCount: hide ? null : Number(l.merged_count ?? 0),
            runs,
            secondOpinionCount: Number(l.second_opinion_count ?? 0),
            closedCount:
              l.closed_count === null || l.closed_count === undefined ? null : Number(l.closed_count),
            followUp: l.follow_up_of_round_id ? { sinceSha: (l.since_sha as string | null) ?? '' } : null,
            lastPostedReviewUrl: (l.last_posted_review_url as string | null) ?? null,
            allPostedCount: Number(l.all_posted_count ?? 0),
          }
        : null,
    };
  });
}

/**
 * The findings the cap held back for a pull request's latest review round (the round the Pull requests tab shows), most
 * important first. No reviewer name. Findings merged into another are never listed. `undefined`: no such pull request.
 */
export async function heldBackFindings(
  db: Queryable,
  prReviewId: string,
): Promise<HeldBackFindingsResponse | undefined> {
  if (!(await one(db, 'SELECT id FROM pr_reviews WHERE id=$1', [prReviewId]))) return undefined;
  const latest = await one(
    db,
    `SELECT id, round_id FROM pr_review_runs WHERE pr_review_id=$1 AND replay_id IS NULL
      ORDER BY started_at DESC, reviewer LIMIT 1`,
    [prReviewId],
  );
  if (!latest) return { runId: null, findings: [] };
  const runs = latest.round_id
    ? await rows(db, 'SELECT id FROM pr_review_runs WHERE round_id=$1 ORDER BY started_at, reviewer', [
        latest.round_id,
      ])
    : [{ id: latest.id }];
  const list = await rows(
    db,
    `SELECT id, rank, severity, path, line, title, body, kind, second_opinion, second_opinion_reason FROM pr_review_findings
      WHERE run_id = ANY($1::uuid[]) AND disposition='held_back' ORDER BY rank NULLS LAST, idx`,
    [runs.map((r) => r.id as string)],
  );
  return {
    runId: (runs[0]?.id ?? latest.id) as string,
    findings: list.map((f) => ({
      id: f.id as string,
      rank: f.rank === null ? null : Number(f.rank),
      severity: f.severity as 'high' | 'medium' | 'low',
      kind: normaliseKind(f.kind),
      path: f.path as string,
      line: f.line === null ? null : Number(f.line),
      title: f.title as string,
      body: f.body as string,
      secondOpinion: Boolean(f.second_opinion),
      secondOpinionReason: (f.second_opinion_reason as string | null) ?? null,
    })),
  };
}

/** The REVIEW.md of the first run (reviewer order) that read one; null when none did. */
function houseRulesOf(runs: ReadonlyArray<Record<string, unknown>>): HouseRulesUsed | null {
  for (const run of runs) {
    const r = HouseRulesUsedSchema.safeParse(run.house_rules);
    if (r.success) return r.data;
  }
  return null;
}
