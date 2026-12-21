import { designGateMustStayWithAda } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { type Queryable, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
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
    const events = await releaseHeldEvents(tx, [deskItemId], `Ada asks you to decide: ${note}`, {
      kind: 'agent',
      agentId,
      role: 'ceo',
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
