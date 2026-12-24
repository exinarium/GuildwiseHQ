import type { ConsultationEndReason, ConsultationOutcome } from '@aom/shared';
import { streamId } from '@aom/shared';
import { changeCardOrderIn, currentPrerequisites, lockCard } from '../commands/card-order.ts';
import { orgScope, projectScope, SYSTEM_ACTOR } from '../commands/common.ts';
import { answerQuestionEvents, escalateEvents } from '../commands/escalation.ts';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { HttpError } from '../errors.ts';

/**
 * The escalation chain colleague → Ada → owner after a consultation ends (docs/investigations/GWP-615-*.md 4.4, 4.7).
 * Runs inside `endConsultation`'s transaction. A plain advice consultation is left alone (GWP-614's behaviour).
 */

const scopeOf = (c: Row) => (c.project_id ? projectScope(c.org_id, c.project_id) : orgScope(c.org_id));

export async function afterConsultationEnded(
  ctx: Ctx,
  tx: Tx,
  id: string,
  end: { outcome: ConsultationOutcome; reason: ConsultationEndReason; detail?: string | undefined },
): Promise<void> {
  const c = await one(tx, 'SELECT * FROM consultations WHERE id=$1', [id]);
  if (!c) return;
  if (c.kind === 'question' && c.desk_item_id) await carryQuestion(ctx, tx, c, end);
  else if (c.kind === 'order' && end.outcome === 'decision') await applyAgreedOrder(ctx, tx, c);
}

/** The colleague step of a card question ended: an answer answers the item; anything else sends it up the chain. */
async function carryQuestion(
  ctx: Ctx,
  tx: Tx,
  c: Row,
  end: { outcome: ConsultationOutcome; reason: ConsultationEndReason; detail?: string | undefined },
): Promise<void> {
  const item = await one(tx, 'SELECT * FROM desk_items WHERE id=$1 FOR UPDATE', [c.desk_item_id]);
  if (!item || item.status !== 'open') return;
  const answerer = await one(
    tx,
    `SELECT a.* FROM consultation_answerers ca JOIN agents a ON a.id = ca.agent_id
      WHERE ca.consultation_id=$1 ORDER BY ca.position LIMIT 1`,
    [c.id],
  );
  if (end.outcome !== 'no_answer' && answerer) {
    const last = await one(
      tx,
      `SELECT parts FROM consultation_turns WHERE consultation_id=$1 AND role='answerer'
        ORDER BY event_seq DESC LIMIT 1`,
      [c.id],
    );
    const text = ((last?.parts ?? []) as Array<{ text: string }>)
      .map((p) => p.text)
      .join('\n')
      .trim();
    if (text) {
      await ctx.store.append(await answerQuestionEvents(tx, item, answerer, { text }), { tx });
      return;
    }
  }
  const who = answerer ? `${answerer.name} (${answerer.role_key})` : 'The colleague';
  const why = end.detail ?? end.reason.replace(/_/g, ' ');
  const { events, route } = await escalateEvents(
    ctx,
    tx,
    item,
    null,
    `${who} could not answer in consultation ${c.id}: ${why}`,
  );
  events.push({
    streamId: streamId.consultation(c.id),
    event: {
      type: 'ConsultationEscalated',
      payload: {
        consultationId: c.id,
        toStep: route.level === 'desk' ? 'owner' : 'ada',
        deskItemId: item.id,
        at: ctx.clock.now().toISOString(),
      },
    } as never,
    actor: SYSTEM_ACTOR,
    scope: scopeOf(c),
  });
  await ctx.store.append(events, { tx });
}

/**
 * The order two agents agreed on becomes a dependency of the "then" card on the "first" card, through the one writer of
 * a card's prerequisites. A cycle, a closed card or another project leaves it unapplied, with the reason recorded.
 */
export async function applyAgreedOrder(ctx: Ctx, tx: Tx, c: Row): Promise<void> {
  const order = (c.proposal as { order?: { first: string; after: string }; by?: string } | null)?.order;
  if (!order || !c.project_id) return;
  const cardOf = (ref: string) =>
    one(tx, 'SELECT * FROM cards WHERE project_id=$1 AND upper(ref)=upper($2)', [c.project_id, ref.trim()]);
  const first = await cardOf(order.first);
  const then = await cardOf(order.after);
  const record = async (applied: boolean, reason?: string) => {
    if (!first || !then) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.consultation(c.id),
          event: {
            type: 'ConsultationOrderApplied',
            payload: {
              consultationId: c.id,
              firstCardId: first.id,
              thenCardId: then.id,
              applied,
              ...(reason ? { reason: reason.slice(0, 500) } : {}),
              at: ctx.clock.now().toISOString(),
            },
          } as never,
          actor: SYSTEM_ACTOR,
          scope: scopeOf(c),
        },
      ],
      { tx },
    );
  };
  if (!first || !then || first.id === then.id) return;
  const lastAgree = await one(
    tx,
    `SELECT t.author_agent_id, a.name FROM consultation_turns t JOIN agents a ON a.id = t.author_agent_id
      WHERE t.consultation_id=$1 AND t.role='answerer' ORDER BY t.event_seq DESC LIMIT 1`,
    [c.id],
  );
  const authorId = (lastAgree?.author_agent_id as string | undefined) ?? (c.asker_agent_id as string);
  const authorName = (lastAgree?.name as string | undefined) ?? 'an agent';
  const locked = await lockCard(tx, then.id as string);
  const existing = await currentPrerequisites(tx, then.id as string);
  if (existing.includes(first.id as string)) {
    await record(false, `${then.ref} already waits for ${first.ref}`);
    return;
  }
  try {
    await changeCardOrderIn(ctx, tx, {
      card: locked,
      next: [...existing, first.id as string],
      author: { kind: 'agent', agentId: authorId, name: authorName },
      note: `Agreed in consultation ${c.id}: ${first.ref} goes first.`,
    });
    await record(true);
  } catch (err) {
    if (err instanceof HttpError) {
      await record(false, err.message);
      return;
    }
    throw err;
  }
}
