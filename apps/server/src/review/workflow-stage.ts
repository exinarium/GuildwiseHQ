import { getStage, resolveOutcome, streamId } from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { workflowView } from '../commands/cards.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { dispatchProjectNow } from '../commands/pr-review-runs.ts';
import { qaEntryEvents } from '../commands/qa.ts';
import { qaFlags } from '../commands/qa-flow.ts';
import { dueServerStageCards } from '../commands/server-stage-due.ts';
import type { Ctx } from '../context.ts';
import { exec, one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { cardChangeTarget } from '../journeys/pr-review-step.ts';
import { requestReview } from './requests.ts';

/**
 * The 'Review on GitHub' workflow stage (a `server` stage with action `pr_review`, entered from Finalize). The server
 * requests a review of the card's finished change (its merge commit, or its pull request) and, when the review ends,
 * routes the card on with `posted` (also when there was nothing new to say) or `not_posted` (it could not run or post),
 * whatever the findings. Advisory: it never blocks anything on GitHub.
 */

/** A pull request a card just opened may not be listed yet; it is waited for this long before the stage gives up. */
export const PR_REVIEW_STAGE_LIST_WAIT_MS = 30 * 60_000;

/**
 * A requested review that no reviewer has started yet is waited for this long (from the later of "the card entered the
 * stage" and "the review was requested"); then the stage goes on with `not_posted`. Only the wait for a reviewer: a
 * started (running) review is never timed out here, it has its own limit (PR_REVIEW_TIMEOUT_MS). The request itself
 * stays queued (a pull request trigger or a journey may wait on it too), and the review caps are not touched.
 */
export const PR_REVIEW_STAGE_REVIEWER_WAIT_MS = 2 * 60 * 60_000; // 2 hours

/** The batch of cards one review stage pass looks at (only cards waiting in a `pr_review` stage). */
const PR_REVIEW_STAGE_BATCH = 50;

/** The thread message when no reviewer started the review within PR_REVIEW_STAGE_REVIEWER_WAIT_MS. */
export const NO_REVIEWER_READY_TEXT = `Review on GitHub: no reviewer was ready within ${PR_REVIEW_STAGE_REVIEWER_WAIT_MS / 3_600_000} hours, so the review did not run. This never blocks the change.`;

/** The stage outcome of a request state: posted continues `posted`; failed or skipped `not_posted`; else waits. */
export function stageOutcomeOf(state: string): 'posted' | 'not_posted' | null {
  if (state === 'posted') return 'posted';
  if (state === 'failed' || state === 'skipped') return 'not_posted';
  return null;
}

/** The scheduler pass over cards waiting in a 'Review on GitHub' stage. Returns the number of cards routed on. */
export async function prReviewStagePass(ctx: Ctx): Promise<number> {
  const due = await dueServerStageCards(ctx.pool, 'pr_review', PR_REVIEW_STAGE_BATCH);
  const start = new Set<string>();
  let moved = 0;
  for (const { id } of due) {
    try {
      const r = await withAppendTx(ctx.pool, async (tx) => {
        const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [id]);
        if (!card || card.status !== 'queued' || card.claim_id) return null;
        const wf = await loadWorkflowById(tx, card.workflow_version_id);
        const stage = wf ? getStage(wf.definition, card.stage) : undefined;
        if (!wf || stage?.kind !== 'server' || stage.server?.action !== 'pr_review') return null;
        const now = ctx.clock.now();
        const complete = async (outcome: 'posted' | 'not_posted', text: string) => {
          const view = { ...workflowView(card), ...(await qaFlags(tx, card)) };
          const resolved = resolveOutcome(wf.definition, view, stage.id, outcome).toStage;
          // into manual QA the assignee is asked here, once, as after Finalize
          const qa = await qaEntryEvents(tx, card, resolved);
          const toStage = qa.toStage;
          await ctx.store.append(
            [
              {
                streamId: streamId.card(card.id),
                event: {
                  type: 'StageCompleted',
                  payload: { cardId: card.id, fromStage: stage.id, toStage, outcome },
                },
                actor: SYSTEM_ACTOR,
                scope: projectScope(card.org_id, card.project_id),
              },
              cardMessage(card, { kind: 'system' }, 'system', text),
              ...qa.events,
            ],
            { tx },
          );
          return 'moved' as const;
        };
        const linked = await one(
          tx,
          // a card enters this stage once, after Finalize: any request for its change answers it
          `SELECT id, state, reason, requested_at FROM pr_review_requests WHERE card_id=$1 ORDER BY requested_at DESC LIMIT 1`,
          [card.id],
        );
        if (linked) {
          const outcome = stageOutcomeOf(linked.state as string);
          if (!outcome) {
            // 'started': a review runs and is never timed out here; 'queued': no reviewer has taken it yet
            if (linked.state !== 'queued') return null;
            const since = Math.max(
              new Date(card.queued_at ?? card.updated_at).getTime(),
              new Date(linked.requested_at).getTime(),
            );
            if (now.getTime() - since < PR_REVIEW_STAGE_REVIEWER_WAIT_MS) return null;
            return complete('not_posted', NO_REVIEWER_READY_TEXT);
          }
          return complete(
            outcome,
            outcome === 'posted'
              ? `Review on GitHub: the review was posted${linked.reason === 'unchanged' ? ' (nothing new since the last review)' : ''}.`
              : `Review on GitHub: the review could not be posted (${linked.reason ?? 'unknown reason'}). This never blocks the change.`,
          );
        }
        const t = await cardChangeTarget(tx, card);
        if (!t.ok) {
          // a pull request the card just opened is listed by the next poll: wait for it, but not for ever
          const waited = now.getTime() - new Date(card.queued_at ?? card.updated_at).getTime();
          if (/has not been listed/.test(t.reason) && waited < PR_REVIEW_STAGE_LIST_WAIT_MS) return null;
          return complete('not_posted', `Review on GitHub: nothing to review (${t.reason}).`);
        }
        const out = await requestReview(
          tx,
          {
            projectId: card.project_id as string,
            repoId: t.repoId,
            prReviewId: t.prReviewId,
            target: t.target,
            source: 'workflow_step',
            pickup: 'direct',
            followUp: t.target.kind === 'pull_request',
            cardId: card.id as string,
          },
          now,
        );
        if (out.kind === 'no_repo')
          return complete('not_posted', 'Review on GitHub: the repository is no longer in the project.');
        if (out.kind === 'trigger_off')
          return complete(
            'not_posted',
            'Review on GitHub: the repository is not configured for PR review (make it PR-only or turn on its pull request, merge or schedule trigger). This never blocks the change.',
          );
        // the same review already ended (another card, a journey): this card takes its outcome at once
        const ended = out.kind === 'existing' ? stageOutcomeOf(out.state) : null;
        if (ended)
          return complete(
            ended,
            ended === 'posted'
              ? 'Review on GitHub: the review was posted.'
              : 'Review on GitHub: the review could not be posted. This never blocks the change.',
          );
        // the same review was already requested (a webhook, a poll, a journey): this card waits on that request
        if (out.kind === 'existing')
          await exec(tx, 'UPDATE pr_review_requests SET card_id=$2 WHERE id=$1 AND card_id IS NULL', [
            out.requestId,
            card.id,
          ]);
        return { start: card.project_id as string };
      });
      if (r === 'moved') moved++;
      else if (r && typeof r === 'object') start.add(r.start);
    } catch (err) {
      ctx.log.warn({ err, cardId: id }, 'could not run the review stage of a card');
    }
  }
  for (const p of start) await dispatchProjectNow(ctx, p);
  return moved;
}
