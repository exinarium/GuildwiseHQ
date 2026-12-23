import { getStage, resolveOutcome, streamId } from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import { workflowView } from '../commands/cards.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { dispatchProjectNow } from '../commands/pr-review-runs.ts';
import { qaEntryEvents } from '../commands/qa.ts';
import { qaFlags } from '../commands/qa-flow.ts';
import type { Ctx } from '../context.ts';
import { exec, one, rows } from '../db/sql.ts';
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

const DUE_SQL = `
SELECT c.id FROM cards c
  JOIN projects p ON p.id = c.project_id AND p.status = 'active' AND p.paused_at IS NULL
  JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
 WHERE st.kind = 'server' AND c.status = 'queued' AND c.claim_id IS NULL
 ORDER BY c.queued_at NULLS LAST, c.created_at
 LIMIT 50`;

/** The stage outcome of a request state: posted continues `posted`; failed or skipped `not_posted`; else waits. */
export function stageOutcomeOf(state: string): 'posted' | 'not_posted' | null {
  if (state === 'posted') return 'posted';
  if (state === 'failed' || state === 'skipped') return 'not_posted';
  return null;
}

/** The scheduler pass over cards waiting in a 'Review on GitHub' stage. Returns the number of cards routed on. */
export async function prReviewStagePass(ctx: Ctx): Promise<number> {
  const due = await rows<{ id: string }>(ctx.pool, DUE_SQL);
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
          `SELECT id, state, reason FROM pr_review_requests WHERE card_id=$1 ORDER BY requested_at DESC LIMIT 1`,
          [card.id],
        );
        if (linked) {
          const outcome = stageOutcomeOf(linked.state as string);
          if (!outcome) return null;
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
