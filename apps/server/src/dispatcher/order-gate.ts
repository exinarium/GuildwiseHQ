import { streamId } from '@aom/shared';
import { cardMessage, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { affinityEvent } from '../commands/question-flow.ts';
import type { Ctx } from '../context.ts';
import { rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { dependencyRefs, landedSql, orderGate, orderRecheckDueSql } from './dependencies.ts';

const BATCH = 20;

/** The thread note of a re-check: what landed, and what runs again before the card merges. */
export function recheckText(ref: string, deps: { ref: string }[]): string {
  const names = dependencyRefs(deps);
  return `${names} landed after ${ref} was reviewed. ${ref} goes back to Build to take the working branch with ${deps.length === 1 ? `${names}'s change` : 'their changes'}; its checks, review and tests run again before it merges.`;
}

/**
 * Cards queued at Finalize whose dependency landed with code after they were verified (built ahead of an 'only the
 * order' dependency, also when its kind was changed since) go back to Build,
 * to take the working branch and run their checks, review and tests again (a change in the first card never lands
 * untested in the second). The previous builder gets affinity. Idempotent: each card is re-read under a row lock
 * (`FOR UPDATE SKIP LOCKED`) and the rule is checked again; once moved, the card is no longer at Finalize.
 */
export async function orderGatePass(ctx: Ctx): Promise<number> {
  const due = await rows<{ id: string }>(
    ctx.pool,
    `SELECT c.id FROM cards c
      WHERE c.stage = 'finalize' AND c.status = 'queued' AND c.claim_id IS NULL
        -- A card built on another card's branch is moved only by its own update (it is checked again there).
        AND c.stack_base_card_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM card_dependencies d JOIN cards dc ON dc.id = d.depends_on_card_id
                         WHERE d.card_id = c.id AND NOT ${landedSql('dc')})
        AND ${orderRecheckDueSql('c')}
      ORDER BY c.number LIMIT ${BATCH}`,
  );
  let moved = 0;
  for (const { id } of due) {
    const done = await withAppendTx(ctx.pool, async (tx) => {
      const card = (
        await tx.query(
          `SELECT * FROM cards WHERE id=$1 AND stage='finalize' AND status='queued' AND claim_id IS NULL
             FOR UPDATE SKIP LOCKED`,
          [id],
        )
      ).rows[0];
      if (!card) return false;
      const gate = await orderGate(tx, card);
      if (gate.stackedOn || gate.waitingFor.length || !gate.recheck.length) return false;
      const builder = (card.original_builder_agent_id ?? card.last_agent_id) as string | null;
      const events: AppendInput[] = [
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'DependencyRecheckDue',
            payload: {
              cardId: card.id,
              dependencies: gate.recheck.map((d) => ({ cardId: d.id, ref: d.ref })),
              fromStage: card.stage,
              toStage: 'build',
            },
          },
          actor: SYSTEM_ACTOR,
          scope: projectScope(card.org_id, card.project_id),
        },
        cardMessage(card, { kind: 'system' }, 'system', recheckText(card.ref, gate.recheck)),
        ...(builder ? [affinityEvent(ctx, card, builder, 'review')] : []),
      ];
      await ctx.store.append(events, { tx });
      return true;
    });
    if (done) moved++;
  }
  return moved;
}
