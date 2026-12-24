import { CARD_ESCALATION_OPTIONS } from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadWorkflowById } from '../catalogue/loader.ts';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { cancelCardIn, moveCardIn } from './cards.ts';
import { cardMessage } from './common.ts';
import { hasActiveBa, queueSpecCardTask } from './spec-card.ts';
import type { Answerer } from './tester-loop.ts';

/** The escalations about one card whose answers act on the card (a parked loop, a repeated question, a conflict, stop-loss). */
export const CARD_ESCALATION_SUBKINDS: ReadonlySet<string> = new Set([
  'loop_parked',
  'repeat_question',
  'repeat_loop',
  'conflict_unresolved',
  'stop_loss',
]);

/**
 * The answer of a card escalation performs its action, in the answer's transaction (after `QuestionAnswered`, which
 * already unblocked the card): `to_ba` sends the card back to the workflow's first stage and queues the BA's spec task,
 * `cancel_card` cancels the card. `retry`, `resolved` and the stored options are plain answers.
 */
export async function cardEscalationAnswered(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  optionId: string | undefined,
  answer: string,
  by: Answerer & { user: AuthSession['user'] },
): Promise<void> {
  if (!CARD_ESCALATION_SUBKINDS.has(item.subkind as string) || !item.card_id || !optionId) return;
  if (optionId !== CARD_ESCALATION_OPTIONS.toBa && optionId !== CARD_ESCALATION_OPTIONS.cancel) return;
  const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [item.card_id]);
  if (!card || ['done', 'cancelled'].includes(card.status)) return;
  if (optionId === CARD_ESCALATION_OPTIONS.cancel) {
    await cancelCardIn(ctx, tx, by.user, card, answer.trim() || 'cancelled from the Desk', {
      actor: by.actor,
    });
    return;
  }
  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  const initial = wf?.definition.initialStage as string | undefined;
  if (initial && card.stage !== initial)
    await moveCardIn(ctx, tx, by.user, card, initial, 'Sent to the BA to rework the card', {
      actor: by.actor,
      by: by.user.displayName,
    });
  const fresh = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [card.id])) as Row;
  if (await hasActiveBa(tx, card.org_id)) {
    await queueSpecCardTask(ctx, tx, fresh, by.actor);
    return;
  }
  await ctx.store.append(
    [
      cardMessage(
        fresh,
        by.author,
        'comment',
        `${card.ref} went back to '${initial ?? card.stage}' to be reworked; no BA is active, so it waits there.`,
      ),
    ],
    { tx },
  );
}
