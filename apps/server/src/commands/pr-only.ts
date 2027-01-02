import { randomUUID } from 'node:crypto';
import {
  configuredForPrReview,
  effectivePrReviewRepoSettings,
  PR_LIST_CAPABILITY,
  type PrReviewPickup,
  type PrReviewProblem,
  RepoListPrsResultSchema,
  streamId,
  triggerMatches,
  watchedBranches,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict, forbidden, notFound } from '../errors.ts';
import { applyBranchHeads } from '../review/branch-heads.ts';
import { parseStoredPrReviewSettings } from '../review/repo-settings.ts';
import { type ReviewRequestInput, requestReview } from '../review/requests.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { postAsFieldFor } from './commit-as.ts';
import { projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { isLocalRepo, LOCAL_REPO_REFUSAL } from './local-repo.ts';
import { previousRound } from './pr-review-rounds.ts';
import { dispatchProjectNow } from './pr-review-runs.ts';
import { evaluateRepoSizes, resolveTimedOutTwice, writeOpenChangeSnapshot } from './pr-size-check.ts';
import { evaluateSizeStatuses, SIZE_POLL_SQL } from './pr-size-status.ts';
import { withdrawSizeExceptionOnClose } from './size-exception.ts';

/**
 * PR-only review. The owner marks a project repository PR-only: its open pull requests are recorded for review (state
 * `not_reviewed`) and no card is built for them. Pull requests that cards open are recorded too (an advisory second
 * opinion next to the card's own review); the size check keeps them out of its stacks. The pull requests come from a workstation that holds the clone and
 * lists them with its own git host login (`repo.list_prs`); the server never holds a forge credential.
 */

/** A PR-only repository is asked for its open pull requests at most this often. */
export const PR_POLL_MS = 5 * 60_000;
/** A request still waiting for an answer is not repeated within this time. */
export const PENDING_MS = 2 * 60_000;
/** A repository whose PR review settings turn on the pull request or merge trigger is polled too (SQL over `r`). */
export const PR_REVIEW_POLL_SQL = `(r.pr_review_settings->'triggers'->>'pullRequest' = 'true'
  OR r.pr_review_settings->'triggers'->>'merge' = 'true'
  OR r.pr_review_settings->'triggers'->>'schedule' = 'true')`;

/**
 * The owner turns PR-only review on or off for a repository. Only the project owner may; nothing is recorded when the
 * value does not change. Turning it on asks for the open pull requests right away, so the owner soon sees the status.
 */
export async function setRepoPrOnly(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  repoId: string,
  prOnly: boolean,
): Promise<void> {
  const changed = await withAppendTx(ctx.pool, async (tx) => {
    const p = await loadVisibleProject(tx, user.id, projectId);
    if (p.my_role !== 'owner') throw forbidden('only the project owner can do this');
    const r = await one(
      tx,
      'SELECT id, pr_only FROM project_repos WHERE id=$1 AND project_id=$2 AND removed_at IS NULL',
      [repoId, projectId],
    );
    if (!r) throw notFound('repository not found');
    if (prOnly && (await isLocalRepo(tx, repoId))) throw conflict('local_repo', LOCAL_REPO_REFUSAL);
    if ((r.pr_only ?? false) === prOnly) return false;
    await ctx.store.append(
      [
        {
          streamId: streamId.project(projectId),
          event: {
            type: 'ProjectRepoPrOnlySet',
            payload: { projectId, repoId, prOnly, at: ctx.clock.now().toISOString(), by: user.id },
          },
          actor: userActor(user.id),
          scope: projectScope(p.org_id, projectId),
        },
      ],
      { tx },
    );
    return true;
  });
  // the repository may have been listed for the size check a moment ago: the owner should not wait for the first recording
  if (changed && prOnly)
    await requestPrList(ctx, repoId, { userId: user.id, force: true }).catch(() => undefined);
}

export type RequestPrListOutcome =
  | { queued: true; requestId: string }
  | { queued: false; reason: 'skipped' | 'throttled' | 'no_clone' | 'old_runner' };

/**
 * Asks a workstation that holds the clone of a PR-only repository for its open pull requests (`repo.list_prs`,
 * read-only). Throttled: never while a request is pending (2 min) nor within 5 minutes of the last answer (`force`: the size check after a timeout reads the list again at once, a pending request is still honoured). Without a
 * capable workstation the reason is stored, so the owner sees why nothing is read.
 */
export async function requestPrList(
  ctx: Ctx,
  repoId: string,
  opts: { userId?: string; force?: boolean; reason?: 'webhook' | 'poll' } = {},
): Promise<RequestPrListOutcome> {
  const now = ctx.clock.now();
  const repo = await one(
    ctx.pool,
    `SELECT r.id, r.project_id, r.remote_url_normalized, r.forge_kind, r.main_branch, r.pr_review_settings, p.org_id
       FROM project_repos r JOIN projects p ON p.id = r.project_id
      WHERE r.id=$1 AND r.removed_at IS NULL AND (r.pr_only OR ${SIZE_POLL_SQL} OR ${PR_REVIEW_POLL_SQL})
        AND p.status='active'`,
    [repoId],
  );
  if (!repo) return { queued: false, reason: 'skipped' };
  const org = await one(ctx.pool, 'SELECT simulation FROM organizations WHERE id=$1', [repo.org_id]);
  if (org?.simulation) return { queued: false, reason: 'skipped' };

  const prior = await one(
    ctx.pool,
    'SELECT state, requested_at, checked_at FROM pr_review_polls WHERE project_repo_id=$1',
    [repoId],
  );
  if (prior?.state === 'pending' && now.getTime() - new Date(prior.requested_at).getTime() < PENDING_MS)
    return { queued: false, reason: 'throttled' };
  if (!opts.force && prior?.checked_at && now.getTime() - new Date(prior.checked_at).getTime() < PR_POLL_MS)
    return { queued: false, reason: 'throttled' };

  const ws = await one(
    ctx.pool,
    `SELECT w.id FROM workstation_repos wr JOIN workstations w ON w.id = wr.workstation_id
       JOIN workstation_capabilities wc ON wc.workstation_id = w.id
      WHERE wr.project_repo_id=$1 AND w.status='active' AND $3 = ANY (wc.capabilities)
      ORDER BY w.connected DESC, (w.user_id = $2::uuid) DESC, w.last_seen_at DESC NULLS LAST LIMIT 1`,
    [repoId, opts.userId ?? null, PR_LIST_CAPABILITY],
  );
  const requestId = randomUUID();
  if (!ws) {
    const anyClone = await one(ctx.pool, 'SELECT 1 FROM workstation_repos WHERE project_repo_id=$1', [
      repoId,
    ]);
    const reason = anyClone ? 'old_runner' : 'no_clone';
    await exec(
      ctx.pool,
      `INSERT INTO pr_review_polls (project_repo_id, request_id, workstation_id, state, detail, requested_at, checked_at)
       VALUES ($1,$2,NULL,'failed',$3,$4,$4)
       ON CONFLICT (project_repo_id) DO UPDATE SET request_id=EXCLUDED.request_id, workstation_id=NULL,
         state='failed', detail=EXCLUDED.detail, requested_at=EXCLUDED.requested_at, checked_at=EXCLUDED.checked_at`,
      [repoId, requestId, reason, now],
    );
    return { queued: false, reason };
  }

  await exec(
    ctx.pool,
    `INSERT INTO pr_review_polls (project_repo_id, request_id, workstation_id, state, detail, requested_at, checked_at, reason)
     VALUES ($1,$2,$3,'pending',NULL,$4,NULL,$5)
     ON CONFLICT (project_repo_id) DO UPDATE SET request_id=EXCLUDED.request_id, workstation_id=EXCLUDED.workstation_id,
       state='pending', requested_at=EXCLUDED.requested_at, reason=EXCLUDED.reason`,
    [repoId, requestId, ws.id, now, opts.reason ?? 'poll'],
  );
  // Only the newest request counts (older answers are dropped), so a request still waiting on any workstation is
  // replaced, and each one expires with its pending window: an offline workstation never collects a backlog.
  await exec(
    ctx.pool,
    `UPDATE runner_commands SET status='failed', last_error='superseded'
      WHERE type='repo.list_prs' AND status IN ('pending','sent') AND payload->>'repoId' = $1`,
    [repoId],
  );
  await enqueueRunnerCommand(
    ctx.pool,
    ws.id,
    'repo.list_prs',
    {
      requestId,
      repoId,
      remoteUrlNormalized: repo.remote_url_normalized,
      ...(repo.forge_kind ? { forge: repo.forge_kind } : {}),
      ...listBranchesField(repo),
      ...(await postAsFieldFor(ctx.pool, repo.project_id, ws.id, { write: false })),
    },
    new Date(now.getTime() + PENDING_MS),
  );
  void Promise.resolve(ctx.services.gateway.deliverPending(ws.id)).catch(() => undefined);
  return { queued: true, requestId };
}

/** The branches a list request also reads the heads of (the merge branch, for the merge trigger and the schedule). */
function listBranchesField(repo: Record<string, unknown>): { branches?: string[] } {
  const branches = watchedBranches(
    parseStoredPrReviewSettings(repo.pr_review_settings),
    (repo.main_branch as string | null) ?? null,
  );
  return branches.length ? { branches } : {};
}

/** The scheduler pass: every PR-only repository of an active project is asked for its open pull requests when due. */
export async function pollPrOnlyRepos(ctx: Ctx): Promise<void> {
  const repos = await rows(
    ctx.pool,
    `SELECT r.id,
            (SELECT m.user_id FROM project_members m WHERE m.project_id = p.id AND m.role='owner' AND m.user_id NOT IN (SELECT id FROM users WHERE kind='operator') LIMIT 1) AS owner_id
       FROM project_repos r JOIN projects p ON p.id = r.project_id
      WHERE (r.pr_only OR ${SIZE_POLL_SQL} OR ${PR_REVIEW_POLL_SQL}) AND r.removed_at IS NULL AND p.status='active'`,
  );
  for (const r of repos) {
    await requestPrList(ctx, r.id as string, { userId: (r.owner_id as string | null) ?? undefined }).catch(
      (err) => ctx.log.error({ err, repoId: r.id }, 'PR list request failed'),
    );
  }
}

/**
 * `command.result` of `repo.list_prs`. In one transaction: drops an answer that a newer request replaced, stores the
 * poll status, and, only while the repository is still PR-only, records each pull request opened since PR-only was
 * turned on (`not_reviewed`), card pull requests included: their review is an advisory second opinion next to the
 * card's own Review stage, which it never changes. A complete list closes recorded pull requests that are no longer open.
 */
export async function applyPrListResult(
  ctx: Ctx,
  payload: Record<string, unknown>,
  ok: boolean,
  result: unknown,
  error: string | undefined,
): Promise<void> {
  const requestId = String(payload.requestId ?? '');
  const repoId = String(payload.repoId ?? '');
  const parsed = RepoListPrsResultSchema.safeParse(result);
  const now = ctx.clock.now();
  let requested = 0;
  let projectOf: string | undefined;
  await withAppendTx(ctx.pool, async (tx) => {
    const poll = await one(
      tx,
      'SELECT reason FROM pr_review_polls WHERE project_repo_id=$1 AND request_id=$2 FOR UPDATE',
      [repoId, requestId],
    );
    if (!poll) return; // a newer request replaced this one
    const r = ok && parsed.success ? parsed.data : undefined;
    if (!r || !r.ok) {
      const state = r && !r.ok && r.reason === 'unsupported' ? 'unsupported' : 'failed';
      const detail = r && !r.ok ? r.reason : 'error';
      // a failed answer forgets the visibility: unknown is the safe side (no card link for a fork)
      await exec(
        tx,
        `UPDATE pr_review_polls SET state=$3, detail=$4, checked_at=$5, repo_visibility=NULL
          WHERE project_repo_id=$1 AND request_id=$2`,
        [
          repoId,
          requestId,
          state,
          r?.ok === false && r.error ? `${detail}: ${r.error}` : (error ?? detail),
          now,
        ],
      );
      return;
    }
    // always overwritten: an answer without a visibility (an older runner) makes it unknown again
    await exec(
      tx,
      `UPDATE pr_review_polls SET state='ok', detail=NULL, checked_at=$3, repo_visibility=$4
        WHERE project_repo_id=$1 AND request_id=$2`,
      [repoId, requestId, now, r.visibility ?? null],
    );
    const repo = await one(
      tx,
      `SELECT r.id, r.project_id, r.pr_only, r.pr_only_since, r.pr_review_since, r.pr_review_settings, p.org_id
         FROM project_repos r JOIN projects p ON p.id = r.project_id
        WHERE r.id=$1 AND r.removed_at IS NULL FOR UPDATE OF r`,
      [repoId],
    );
    if (!repo) return;
    const projectId = repo.project_id as string;
    // a list a webhook hint asked for: its requests are webhook pick-ups
    const pickup: PrReviewPickup = poll.reason === 'webhook' ? 'webhook' : 'poll';
    // the merge branch head (pr-list:2): a moved head is a merge; the settings decide whether it starts anything
    if (r.branches?.length)
      requested += await applyBranchHeads(tx, { projectId, repoId, branches: r.branches, pickup }, now);
    if (requested > 0) projectOf = projectId;
    // Off means off: an answer that arrives after PR-only (and the PR review pull request or merge trigger) was turned
    // off records no pull request for review. The open list and the hard size check still follow (they need no switch).
    const sinceAt = repo.pr_only && repo.pr_only_since ? repo.pr_only_since : repo.pr_review_since;
    const configured = configuredForPrReview(
      repo.pr_only === true,
      parseStoredPrReviewSettings(repo.pr_review_settings),
    );
    if (!configured || !sinceAt) {
      await writeOpenChangeSnapshot(tx, repoId, r.changes, r.complete, now);
      await evaluateSizeStatuses(ctx, tx, projectId, repoId, now);
      return;
    }
    const since = new Date(sinceAt).getTime();
    const known = new Map(
      (
        await rows(
          tx,
          // pull requests only: a range subject is not on the list and must not be closed by it
          `SELECT id, change_id, closed_at, changed_lines, review_state FROM pr_reviews
            WHERE project_repo_id=$1 AND subject_kind='pull_request'`,
          [repoId],
        )
      ).map((k) => [k.change_id as string, k]),
    );
    const scope = projectScope(repo.org_id as string, projectId);
    const events = [];
    const opened: ReviewRequestInput[] = [];
    const updated: { prReviewId: string; input: ReviewRequestInput }[] = [];
    for (const c of r.changes) {
      const k = known.get(c.id);
      const prNumber = Number(c.id);
      const pr =
        Number.isInteger(prNumber) && prNumber > 0 && c.headSha ? { prNumber, headSha: c.headSha } : null;
      // a known open pull request never reviewed (recorded before requests existed, or its request was skipped) gets
      // an opened request for its head; one already reviewed gets a follow-up on new commits
      if (k && !k.closed_at && pr && k.review_state === 'not_reviewed')
        opened.push({
          projectId,
          repoId,
          prReviewId: k.id as string,
          target: { kind: 'pull_request', ...pr },
          source: 'pr_opened',
          pickup,
          baseBranch: c.base,
        });
      else if (k && !k.closed_at && pr)
        updated.push({
          prReviewId: k.id as string,
          input: {
            projectId,
            repoId,
            prReviewId: k.id as string,
            target: { kind: 'pull_request', ...pr },
            source: 'pr_updated',
            pickup,
            baseBranch: c.base,
            followUp: true,
          },
        });
      if (k) {
        // the size of a known open pull request follows the forge (new commits change it)
        const size = c.changedLines ?? null;
        if (!k.closed_at && size !== null && size !== (k.changed_lines ?? null))
          events.push({
            streamId: streamId.project(projectId),
            event: {
              type: 'PrReviewSizeChanged' as const,
              payload: { projectId, repoId, prReviewId: k.id as string, changedLines: size },
            },
            actor: SYSTEM_ACTOR,
            scope,
          });
        continue;
      }
      if (new Date(c.createdAt).getTime() < since) continue;
      const prReviewId = randomUUID();
      if (pr)
        opened.push({
          projectId,
          repoId,
          prReviewId,
          target: { kind: 'pull_request', ...pr },
          source: 'pr_opened',
          pickup,
          baseBranch: c.base,
        });
      events.push({
        streamId: streamId.project(projectId),
        event: {
          type: 'PrReviewRecorded' as const,
          payload: {
            projectId,
            repoId,
            prReviewId,
            changeId: c.id,
            url: c.url,
            title: c.title,
            author: c.author,
            headBranch: c.head,
            baseBranch: c.base,
            openedAt: new Date(c.createdAt).toISOString(),
            state: 'not_reviewed' as const,
            changedLines: c.changedLines ?? null,
          },
        },
        actor: SYSTEM_ACTOR,
        scope,
      });
    }
    if (r.complete) {
      const open = new Set(r.changes.map((c) => c.id));
      for (const [changeId, k] of known) {
        if (k.closed_at || open.has(changeId)) continue;
        events.push({
          streamId: streamId.project(projectId),
          event: {
            type: 'PrReviewClosed' as const,
            payload: { projectId, repoId, prReviewId: k.id as string },
          },
          actor: SYSTEM_ACTOR,
          scope,
        });
      }
    }
    if (events.length) await ctx.store.append(events, { tx });
    // Review requests, after the pull requests are recorded. One per pull request and head (the dedupe key): a webhook
    // hint and the poll of the same head give one request. An updated pull request is a follow-up round, and only after
    // a posted round on an older head. A reviewed pull request with no posted round (its round failed or timed out) is
    // left to a review by hand, as before: there is nothing to follow up, and automatic runs never restart by themselves.
    for (const input of opened) if ((await requestReview(tx, input, now)).kind === 'created') requested++;
    for (const u of updated) {
      const last = await previousRound(tx, u.prReviewId);
      if (!last || u.input.target.headSha === last.headSha) continue;
      if ((await requestReview(tx, u.input, now)).kind === 'created') requested++;
    }
    projectOf = projectId;
    // The size check, after the pull requests are recorded and in the same transaction: the open list is stored as the
    // chain's source, a closed pull request stops waiting for the owner, and over-budget chains are sent back.
    await writeOpenChangeSnapshot(tx, repoId, r.changes, r.complete, now);
    for (const e of events)
      if (e.event.type === 'PrReviewClosed') {
        await resolveTimedOutTwice(ctx, tx, e.event.payload.prReviewId, 'closed');
        await withdrawSizeExceptionOnClose(ctx, tx, e.event.payload.prReviewId);
      }
    await evaluateRepoSizes(ctx, tx, projectId, repo.org_id as string, repoId);
    // The hard size check last, so an exception withdrawn above is seen.
    await evaluateSizeStatuses(ctx, tx, projectId, repoId, now);
  });
  // a new request starts its review now, not on the next scheduler tick (a webhook pick-up within seconds)
  if (projectOf && requested > 0) await dispatchProjectNow(ctx, projectOf);
}

export type ReviewEligiblePr = {
  id: string;
  repoId: string;
  changeId: string;
  url: string;
  title: string;
  author: string | null;
  headBranch: string;
  baseBranch: string;
  openedAt: Date;
  changedLines: number | null;
};

/**
 * The open pull requests that wait for review: recorded `not_reviewed`, not closed, on a repository that is PR-only
 * now, and either opened on a branch whose pull requests the repository's settings review (`triggerMatches`: the pull
 * request trigger on, the base branch inside the branch filter) or asked for explicitly (a queued request: a journey or
 * workflow step, a manual run). A pull request into a filtered branch, or on a repository whose pull request trigger
 * is off (merge or schedule only), never starts here by itself. The single place reviewer work is picked from; a
 * repository switched off contributes nothing.
 */
export async function listReviewEligiblePrs(db: Queryable, projectId: string): Promise<ReviewEligiblePr[]> {
  const list = await rows(
    db,
    `SELECT pr.id, pr.project_repo_id, pr.change_id, pr.url, pr.title, pr.author, pr.head_branch, pr.base_branch,
            pr.opened_at, pr.changed_lines, r.main_branch, r.pr_review_settings,
            EXISTS (SELECT 1 FROM pr_review_requests q
                     WHERE q.pr_review_id = pr.id AND q.state = 'queued'
                       AND q.source NOT IN ('pr_opened','pr_updated')) AS asked
       FROM pr_reviews pr JOIN project_repos r ON r.id = pr.project_repo_id
      WHERE pr.project_id=$1 AND pr.closed_at IS NULL AND pr.review_state='not_reviewed'
        AND pr.subject_kind='pull_request'
        AND (r.pr_only OR ${PR_REVIEW_POLL_SQL}) AND r.removed_at IS NULL
      ORDER BY pr.opened_at, pr.change_id`,
    [projectId],
  );
  return list.filter(prTriggerAllows).map((p) => ({
    id: p.id as string,
    repoId: p.project_repo_id as string,
    changeId: p.change_id as string,
    url: p.url as string,
    title: p.title as string,
    author: (p.author as string | null) ?? null,
    headBranch: p.head_branch as string,
    baseBranch: p.base_branch as string,
    openedAt: new Date(p.opened_at),
    changedLines: p.changed_lines === null || p.changed_lines === undefined ? null : Number(p.changed_lines),
  }));
}

/**
 * May this recorded pull request start a review by itself: asked for explicitly (a step or manual request), or a pull
 * request the repository's settings enable (the same `triggerMatches` the requests use, as an opened pull request).
 */
export function prTriggerAllows(p: Record<string, unknown>): boolean {
  if (p.asked === true) return true;
  const settings = effectivePrReviewRepoSettings(parseStoredPrReviewSettings(p.pr_review_settings));
  return triggerMatches(
    settings,
    { source: 'pr_opened', baseBranch: p.base_branch as string },
    (p.main_branch as string | null) ?? null,
  );
}

/** The PR-only status per repository of a project, for the repository DTO (`prReview`). */
export async function loadPrReviewStatus(
  db: Queryable,
  projectId: string,
): Promise<Map<string, { waiting: number; checkedAt: string | null; problem: PrReviewProblem | null }>> {
  const list = await rows(
    db,
    `SELECT r.id,
            (SELECT count(*)::int FROM pr_reviews pr
              WHERE pr.project_repo_id = r.id AND pr.closed_at IS NULL AND pr.review_state='not_reviewed'
                AND pr.subject_kind='pull_request') AS waiting,
            pl.state, pl.detail, pl.checked_at
       FROM project_repos r LEFT JOIN pr_review_polls pl ON pl.project_repo_id = r.id
      WHERE r.project_id=$1 AND r.pr_only`,
    [projectId],
  );
  const out = new Map<
    string,
    { waiting: number; checkedAt: string | null; problem: PrReviewProblem | null }
  >();
  for (const r of list) {
    out.set(r.id as string, {
      waiting: Number(r.waiting ?? 0),
      checkedAt: r.checked_at ? new Date(r.checked_at).toISOString() : null,
      problem: pollProblem(r.state as string | null, r.detail as string | null),
    });
  }
  return out;
}

/** Why the open pull requests of a repository are not read, from the stored poll status; null when they are. */
export function pollProblem(state: string | null, detail: string | null): PrReviewProblem | null {
  if (state === 'unsupported') return 'unsupported';
  if (state !== 'failed') return null;
  const reason = (detail ?? '').split(':')[0];
  if (reason === 'no_clone' || reason === 'old_runner' || reason === 'not_connected') return reason;
  return 'error';
}
