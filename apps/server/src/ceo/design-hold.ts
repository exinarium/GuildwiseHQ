import { designGateMustStayWithAda, streamId } from '@aom/shared';
import { agentActor, projectScope } from '../commands/common.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { DEFAULT_CEO_NAME } from '../push/ceo-name.ts';
import { involvementLevelOf } from './involvement.ts';
import { releaseHeldEvents } from './signals.ts';

/**
 * Ada escalates a design approval to the owner (check-ins and hands-on only; the action refuses it at hands-off): the
 * gate's Desk item, held for her, is released to the owner's Desk with her note. The owner's approval is then the final
 * step, as before.
 */
export async function escalateDesignToOwner(
  ctx: Ctx,
  cardId: string,
  deskItemId: string | null,
  note: string,
  agentId: string,
): Promise<number> {
  if (!deskItemId) throw new Error(`card ${cardId} has no approval item to escalate`);
  return withAppendTx(ctx.pool, async (tx) => {
    const ceo = await one<{ name: string | null }>(tx, 'SELECT name FROM agents WHERE id=$1', [agentId]);
    const name = ceo?.name?.trim() || DEFAULT_CEO_NAME;
    const events = await releaseHeldEvents(tx, [deskItemId], `${name} asks you to decide: ${note}`, {
      kind: 'agent',
      agentId,
      role: 'ceo',
    });
    const card = await one(tx, 'SELECT id, org_id, project_id FROM cards WHERE id=$1', [cardId]);
    if (card)
      events.push({
        streamId: streamId.card(cardId),
        event: {
          type: 'DesignApprovalEscalated',
          payload: {
            cardId,
            from: 'ada',
            to: 'owner',
            reason: 'ada_escalated',
            byAgentId: agentId,
            note: note.slice(0, 4000),
            reasons: [],
            newEpisode: false,
            designerAgentIds: [],
          },
        },
        actor: agentActor(agentId),
        scope: projectScope(card.org_id, card.project_id),
      });
    await ctx.store.append(events, { tx });
    return events.length;
  });
}

/**
 * The held items, out of `ids`, that must stay with Ada: a design gate's approval held for her at hands-off. No release
 * path (the hold deadline, a triage pass) may put a design approval on the owner's Desk there (GW2-07 switch 1). A
 * paused or unreachable Ada is released by `releaseInvolvementHoldsWithoutCeo`, which does not ask this.
 */
export async function designHoldsKeptForAda(db: Queryable, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const held = await rows<{ id: string; org_id: string }>(
    db,
    `SELECT id, org_id FROM desk_items
      WHERE id = ANY($1::uuid[]) AND held_for = 'approval_step' AND (data ? 'design')`,
    [ids],
  );
  const kept = new Set<string>();
  const levels = new Map<string, Awaited<ReturnType<typeof involvementLevelOf>>>();
  for (const h of held) {
    if (!levels.has(h.org_id)) levels.set(h.org_id, await involvementLevelOf(db, h.org_id));
    const level = levels.get(h.org_id) ?? 'hands_on';
    if (designGateMustStayWithAda({ level, designGate: true })) kept.add(h.id);
  }
  return kept;
}
