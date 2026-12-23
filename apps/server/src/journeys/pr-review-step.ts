import {
  type JourneyDefinition,
  type JourneyPrReviewStep,
  type PrReviewTarget,
  prReviewFailureText,
  redactSecretShapes,
} from '@aom/shared';
import { advanceIn, loadDefinition, lockInstance } from '../commands/journey-runtime.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { requestReview } from '../review/requests.ts';

const SHA40 = /^[0-9a-f]{40}$/;

export type StepTarget =
  | { ok: true; repoId: string; target: PrReviewTarget; prReviewId: string | null; cardId: string | null }
  | { ok: false; reason: string };

/** The pull request number of a GitHub pull request URL. */
export function prNumberOf(url: string): number | null {
  const m = /\/pull\/(\d{1,9})(?:[/?#]|$)/.exec(url);
  return m ? Number(m[1]) : null;
}

/**
 * What the change of a finalized card is: a merge (its merge commit against the first parent, as a commit range on the
 * card's base branch) or a pull request (the recorded pull request at its last seen head). Pure apart from the reads.
 */
export async function previousCardTarget(db: Queryable, instanceId: string): Promise<StepTarget> {
  const card = await one(
    db,
    `SELECT c.id, c.repo_id, c.base_branch, c.finalize_action, c.finalize_result
       FROM journey_step_runs r JOIN cards c ON c.id = r.card_id
      WHERE r.instance_id=$1 AND r.card_id IS NOT NULL ORDER BY r.visit DESC LIMIT 1`,
    [instanceId],
  );
  if (!card) return { ok: false, reason: 'there is no previous card in this journey' };
  return cardChangeTarget(db, card);
}

/**
 * The finished change of a card (needs `id, repo_id, base_branch, finalize_action, finalize_result`): its merge commit
 * as a range, or its pull request at the last seen head. Shared by the journey step and the workflow stage.
 */
export async function cardChangeTarget(db: Queryable, card: Row): Promise<StepTarget> {
  if (!card.repo_id) return { ok: false, reason: 'the previous card has no repository' };
  const result = (card.finalize_result ?? {}) as { mergeCommit?: string; prUrl?: string };
  if (card.finalize_action === 'merge' && result.mergeCommit && SHA40.test(result.mergeCommit)) {
    if (!card.base_branch) return { ok: false, reason: 'the previous card has no base branch' };
    return {
      ok: true,
      repoId: card.repo_id as string,
      cardId: card.id as string,
      prReviewId: null,
      target: {
        kind: 'commit_range',
        branch: card.base_branch as string,
        baseSha: null,
        headSha: result.mergeCommit,
        mergedPr: null,
      },
    };
  }
  const prNumber = card.finalize_action === 'pr' && result.prUrl ? prNumberOf(result.prUrl) : null;
  if (prNumber) {
    const pr = await one(
      db,
      `SELECT pr.id, (SELECT x.head_sha FROM pr_review_rounds x WHERE x.pr_review_id = pr.id AND x.head_sha IS NOT NULL
                       ORDER BY x.started_at DESC LIMIT 1) AS head_sha
         FROM pr_reviews pr WHERE pr.project_repo_id=$1 AND pr.change_id=$2`,
      [card.repo_id, String(prNumber)],
    );
    const head = (pr?.head_sha as string | null) ?? null;
    if (!pr || !head)
      return { ok: false, reason: `pull request #${prNumber} has not been listed for review yet` };
    return {
      ok: true,
      repoId: card.repo_id as string,
      cardId: card.id as string,
      prReviewId: pr.id as string,
      target: { kind: 'pull_request', prNumber, headSha: head },
    };
  }
  return { ok: false, reason: 'the previous card did not merge or open a pull request' };
}

/** The latest seen head of a branch (merge trigger heads), reviewed against its first parent. */
async function branchTarget(db: Queryable, repoId: string, branch: string): Promise<StepTarget> {
  // branch heads are recorded by the merge trigger (a later migration); without the table nothing was seen yet
  const known = await one(db, `SELECT to_regclass('pr_review_branch_heads') IS NOT NULL AS ok`, []);
  const head = known?.ok
    ? await one(db, `SELECT head_sha FROM pr_review_branch_heads WHERE project_repo_id=$1 AND branch=$2`, [
        repoId,
        branch,
      ])
    : null;
  if (!head?.head_sha) return { ok: false, reason: `the head of ${branch} has not been seen yet` };
  return {
    ok: true,
    repoId,
    cardId: null,
    prReviewId: null,
    target: { kind: 'commit_range', branch, baseSha: null, headSha: head.head_sha as string, mergedPr: null },
  };
}

/**
 * Executor for a `pr_review` step: records a review request linked to this visit and leaves the run waiting. The
 * request's end advances the step (see settleJourneyReviewSteps). A change that cannot be reviewed fails the step at
 * once with the reason; findings never do.
 */
export async function enterPrReviewStep(
  ctx: Ctx,
  tx: Tx,
  inst: Row,
  def: JourneyDefinition,
  run: Row,
): Promise<AppendInput[]> {
  const step = def.steps.find((s) => s.id === run.step_id) as JourneyPrReviewStep;
  const t =
    step.source.from === 'branch'
      ? step.source.repoId && step.source.branch
        ? await branchTarget(tx, step.source.repoId, step.source.branch)
        : ({ ok: false, reason: 'the step has no repository or branch' } as const)
      : await previousCardTarget(tx, inst.id as string);
  const now = ctx.clock.now();
  let failure: string | null = t.ok ? null : t.reason;
  let requestId: string | null = null;
  if (t.ok) {
    const out = await requestReview(
      tx,
      {
        projectId: inst.project_id as string,
        repoId: t.repoId,
        prReviewId: t.prReviewId,
        target: t.target,
        source: 'journey_step',
        pickup: 'direct',
        followUp: t.target.kind === 'pull_request',
        journey: { instanceId: inst.id as string, visit: Number(run.visit) },
        ...(t.cardId ? { cardId: t.cardId } : {}),
      },
      now,
    );
    if (out.kind === 'no_repo') failure = 'the repository is no longer in the project';
    else if (out.kind === 'trigger_off')
      failure =
        'the repository is not configured for PR review (make it PR-only or turn on its pull request, merge or schedule trigger)';
    else {
      requestId = out.requestId;
      // every visit waits on its own row, so one request (a webhook's, a poll's, another visit's) can answer several
      await exec(
        tx,
        `INSERT INTO pr_review_step_waits (instance_id, visit, request_id, project_id, created_at)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (instance_id, visit) DO NOTHING`,
        [inst.id, run.visit, requestId, inst.project_id, now],
      );
      // the same review already ended (an earlier visit, another journey): this visit takes its outcome at once
      const ended = out.kind === 'existing' ? stepOutcomeOf(out.state) : null;
      if (ended) {
        if (ended === 'done') await advanceIn(ctx, tx, inst, def, run, 'done', null);
        else {
          const r = await one(tx, REQUEST_FAILURE_SQL, [requestId]);
          await advanceIn(
            ctx,
            tx,
            inst,
            def,
            run,
            'cancelled',
            null,
            'failed',
            failedReason(r?.reason, r?.run_error),
          );
        }
        ctx.log.info(
          { instanceId: inst.id, visit: run.visit, requestId },
          'review step took an ended review',
        );
        return [];
      }
    }
  }
  if (failure) {
    await advanceIn(ctx, tx, inst, def, run, 'cancelled', null, 'failed', failure);
    ctx.log.info({ instanceId: inst.id, visit: run.visit, reason: failure }, 'review step could not start');
    return [];
  }
  ctx.log.info({ instanceId: inst.id, visit: run.visit, requestId }, 'review step requested a review');
  return [];
}

/**
 * The reason a failed or skipped review request gives the step, in plain words, with the redacted error of the run that
 * ended the round when there is one (it carries the HTTP status of a failed post).
 */
export function failedReason(reason: unknown, runError?: unknown): string {
  const text = prReviewFailureText(typeof reason === 'string' ? reason : null);
  const err = typeof runError === 'string' ? redactSecretShapes(runError).trim().slice(0, 200) : '';
  return err ? `${text} (${err})` : text;
}

/** The request's reason and the error of the run that caused its round to end (pr_review_rounds.cause_run_id). */
const REQUEST_FAILURE_SQL = `
SELECT q.reason, r.error AS run_error FROM pr_review_requests q
  LEFT JOIN pr_review_rounds x ON x.id = q.round_id
  LEFT JOIN pr_review_runs r ON r.id = x.cause_run_id
 WHERE q.id = $1`;

/** The step outcome of a review request state: posted (also unchanged) continues `done`; anything else `failed`. */
export function stepOutcomeOf(state: string): 'done' | 'failed' | null {
  if (state === 'posted') return 'done';
  if (state === 'failed' || state === 'skipped') return 'failed';
  return null;
}

/**
 * Advances every waiting review step whose request has ended. Findings never decide: a posted review continues `done`
 * however many findings it had; a review that could not run or post continues `failed`.
 */
export async function settleJourneyReviewSteps(ctx: Ctx, projectId: string | null = null): Promise<number> {
  const ended = await rows(
    ctx.pool,
    `SELECT w.instance_id, w.visit, q.state, q.reason, r.error AS run_error
       FROM pr_review_step_waits w JOIN pr_review_requests q ON q.id = w.request_id
       JOIN journey_instances i ON i.id = w.instance_id
       LEFT JOIN pr_review_rounds x ON x.id = q.round_id
       LEFT JOIN pr_review_runs r ON r.id = x.cause_run_id
      WHERE q.state IN ('posted','failed','skipped') AND i.status='waiting' AND i.current_visit = w.visit
        AND ($1::uuid IS NULL OR w.project_id = $1) LIMIT 100`,
    [projectId],
  );
  let n = 0;
  for (const e of ended) {
    const outcome = stepOutcomeOf(e.state as string);
    if (!outcome) continue;
    const moved = await withAppendTx(ctx.pool, async (tx) => {
      const inst = await lockInstance(tx, e.instance_id as string, Number(e.visit), 'waiting');
      if (!inst) return false;
      const run = await one(tx, 'SELECT * FROM journey_step_runs WHERE instance_id=$1 AND visit=$2', [
        e.instance_id,
        e.visit,
      ]);
      if (!run || run.status !== 'waiting') return false;
      const def = await loadDefinition(tx, inst.journey_id, inst.journey_version);
      if (outcome === 'done') await advanceIn(ctx, tx, inst, def, run, 'done', null);
      else
        await advanceIn(
          ctx,
          tx,
          inst,
          def,
          run,
          'cancelled',
          null,
          'failed',
          failedReason(e.reason, e.run_error),
        );
      return true;
    });
    if (moved) n++;
  }
  return n;
}
