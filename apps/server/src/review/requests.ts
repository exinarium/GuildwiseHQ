import { randomUUID } from 'node:crypto';
import {
  capClassOf,
  configuredForPrReview,
  effectivePrReviewRepoSettings,
  type PrReviewPickup,
  type PrReviewRequestState,
  type PrReviewSource,
  type PrReviewTarget,
  PrReviewTargetSchema,
  reviewDedupeKey,
  triggerMatches,
} from '@aom/shared';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { parseStoredPrReviewSettings } from './repo-settings.ts';

/**
 * The one entry point for every PR review trigger. A request is recorded once per dedupe key (repository + pull
 * request or range + head): a webhook hint, a poll and a double click for the same head give one request.
 */

export interface ReviewRequestInput {
  projectId: string;
  repoId: string;
  /** The subject row (a recorded pull request). */
  prReviewId?: string | null;
  target: PrReviewTarget;
  source: PrReviewSource;
  pickup: PrReviewPickup;
  /** Pull request events: the branch the pull request targets (for the branch filter). */
  baseBranch?: string;
  /** A follow-up round on the new commits (an updated pull request, or a manual run on a reviewed one). */
  followUp?: boolean;
  journey?: { instanceId: string; visit: number };
  cardId?: string;
}

export type ReviewRequestOutcome =
  | { kind: 'created'; requestId: string }
  | { kind: 'existing'; requestId: string; state: PrReviewRequestState }
  /** The repository's settings do not enable this trigger or branch: nothing starts. */
  | { kind: 'trigger_off' }
  | { kind: 'no_repo' };

/** Records a review request unless the same review was already requested. Runs inside the caller's transaction. */
export async function requestReview(
  tx: Queryable,
  input: ReviewRequestInput,
  now: Date,
): Promise<ReviewRequestOutcome> {
  const target = PrReviewTargetSchema.parse(input.target);
  const repo = await one(
    tx,
    `SELECT id, main_branch, pr_only, pr_review_settings FROM project_repos
      WHERE id=$1 AND project_id=$2 AND removed_at IS NULL`,
    [input.repoId, input.projectId],
  );
  if (!repo) return { kind: 'no_repo' };
  const stored = parseStoredPrReviewSettings(repo.pr_review_settings);
  // A step's request on a repository the reviewer gate refuses would wait for ever: say so now instead.
  if (
    (input.source === 'journey_step' || input.source === 'workflow_step') &&
    !configuredForPrReview(repo.pr_only === true, stored)
  )
    return { kind: 'trigger_off' };
  const settings = effectivePrReviewRepoSettings(stored);
  const event = {
    source: input.source,
    baseBranch: input.baseBranch,
    branch: target.kind === 'commit_range' ? target.branch : undefined,
  };
  if (!triggerMatches(settings, event, (repo.main_branch as string | null) ?? null))
    return { kind: 'trigger_off' };

  const key = reviewDedupeKey(input.repoId, target);
  const id = randomUUID();
  const inserted = await one(
    tx,
    `INSERT INTO pr_review_requests
       (id, project_id, project_repo_id, pr_review_id, dedupe_key, source, pickup, cap_class, follow_up, target,
        journey_instance_id, journey_visit, card_id, requested_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [
      id,
      input.projectId,
      input.repoId,
      input.prReviewId ?? null,
      key,
      input.source,
      input.pickup,
      capClassOf(input.source),
      input.followUp ?? input.source === 'pr_updated',
      JSON.stringify(target),
      input.journey?.instanceId ?? null,
      input.journey?.visit ?? null,
      input.cardId ?? null,
      now,
    ],
  );
  if (inserted) return { kind: 'created', requestId: id };
  const existing = await one(tx, 'SELECT id, state FROM pr_review_requests WHERE dedupe_key=$1', [key]);
  return {
    kind: 'existing',
    requestId: existing?.id as string,
    state: existing?.state as PrReviewRequestState,
  };
}

export interface QueuedReviewRequest {
  id: string;
  repoId: string;
  prReviewId: string | null;
  source: PrReviewSource;
  pickup: PrReviewPickup;
  capClass: 'auto' | 'manual';
  followUp: boolean;
  target: PrReviewTarget;
  requestedAt: Date;
}

/** The queued requests of a project, oldest first. */
export async function listQueuedRequests(db: Queryable, projectId: string): Promise<QueuedReviewRequest[]> {
  const list = await rows(
    db,
    `SELECT id, project_repo_id, pr_review_id, source, pickup, cap_class, follow_up, target, requested_at
       FROM pr_review_requests WHERE project_id=$1 AND state='queued' ORDER BY requested_at, id`,
    [projectId],
  );
  return list.map((r) => ({
    id: r.id as string,
    repoId: r.project_repo_id as string,
    prReviewId: (r.pr_review_id as string | null) ?? null,
    source: r.source as PrReviewSource,
    pickup: r.pickup as PrReviewPickup,
    capClass: r.cap_class as 'auto' | 'manual',
    followUp: r.follow_up as boolean,
    target: PrReviewTargetSchema.parse(r.target),
    requestedAt: new Date(r.requested_at),
  }));
}

/** A request's round started. */
export async function markRequestStarted(
  tx: Queryable,
  requestId: string,
  roundId: string,
  now: Date,
): Promise<void> {
  await exec(
    tx,
    `UPDATE pr_review_requests SET state='started', round_id=$2, started_at=$3 WHERE id=$1 AND state='queued'`,
    [requestId, roundId, now],
  );
}

/**
 * The requests of a round ended. `unchanged` (nothing new on the head) ends as posted: there was nothing to say, and a
 * step waiting on it continues. Findings never decide the state.
 */
export async function endRequestsOfRound(
  tx: Queryable,
  roundId: string,
  state: 'posted' | 'failed' | 'skipped',
  reason: string | null,
  now: Date,
): Promise<string[]> {
  const ended = await rows(
    tx,
    `UPDATE pr_review_requests SET state=$2, reason=$3, ended_at=$4
      WHERE round_id=$1 AND state='started' RETURNING id`,
    [roundId, state, reason, now],
  );
  return ended.map((r) => r.id as string);
}

/**
 * A round started on a pull request: every queued request of that pull request is answered by it (the opened request,
 * an updated one, a manual one). Returns the ids it linked.
 */
export async function linkQueuedRequestsToRound(
  tx: Queryable,
  prReviewId: string,
  roundId: string,
  now: Date,
): Promise<string[]> {
  const linked = await rows(
    tx,
    `UPDATE pr_review_requests SET state='started', round_id=$2, started_at=$3
      WHERE pr_review_id=$1 AND state='queued' RETURNING id`,
    [prReviewId, roundId, now],
  );
  return linked.map((r) => r.id as string);
}

/** The request state a finished round gives: posted (also `unchanged`: nothing new to say), otherwise failed. */
export function requestStateOfRound(
  roundState: string,
): { state: 'posted' | 'failed'; reason: string | null } | null {
  if (roundState === 'running' || roundState === 'posting') return null;
  if (roundState === 'posted') return { state: 'posted', reason: null };
  if (roundState === 'unchanged') return { state: 'posted', reason: 'unchanged' };
  return { state: 'failed', reason: roundState };
}

/**
 * Ends the started requests of a project whose round has finished, whatever way it ended (posted, unchanged, failed,
 * timed out, swept). Findings never decide the state. Returns the number ended.
 */
export async function settleEndedRequests(tx: Queryable, projectId: string, now: Date): Promise<number> {
  const started = await rows(
    tx,
    `SELECT q.id, x.state, x.end_code FROM pr_review_requests q JOIN pr_review_rounds x ON x.id = q.round_id
      WHERE q.project_id=$1 AND q.state='started' AND x.state NOT IN ('running','posting')`,
    [projectId],
  );
  let n = 0;
  for (const r of started) {
    const end = requestStateOfRound(r.state as string);
    if (!end) continue;
    const reason = end.state === 'failed' && r.end_code ? `${end.reason}: ${r.end_code}` : end.reason;
    await exec(
      tx,
      `UPDATE pr_review_requests SET state=$2, reason=$3, ended_at=$4 WHERE id=$1 AND state='started'`,
      [r.id, end.state, reason, now],
    );
    n++;
  }
  return n;
}

/** A queued request that will not start (its pull request closed, or no review was ever posted to follow up). */
export async function skipRequest(
  tx: Queryable,
  requestId: string,
  reason: string,
  now: Date,
): Promise<void> {
  await exec(
    tx,
    `UPDATE pr_review_requests SET state='skipped', reason=$2, ended_at=$3 WHERE id=$1 AND state='queued'`,
    [requestId, reason, now],
  );
}
