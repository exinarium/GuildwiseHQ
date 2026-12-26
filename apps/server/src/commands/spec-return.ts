import { streamId } from '@aom/shared';
import { loadWorkflowById } from '../catalogue/loader.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { completeDraft } from './ba-intake.ts';
import { moveCardIn } from './cards.ts';
import { agentActor, cardMessage, projectScope } from './common.ts';
import { missingText, needsSpecifyingItem, splitOwner } from './spec-card.ts';

/**
 * The planner found the card without the fields it needs. The card goes back to the BA's specify step, once; a card that
 * lacks them again (or that no BA can complete) raises an unpinned `spec_needed` alert, held for the CEO's triage. It is
 * never a question shift: a question shift cannot write card fields.
 */

/** How many times the card was sent back from planning to be specified. */
export async function specReturnCount(db: Queryable, cardId: string): Promise<number> {
  const r = await one(
    db,
    `SELECT count(*)::int AS n FROM events WHERE stream_id=$1 AND type='CardReturnedForSpec'`,
    [streamId.card(cardId)],
  );
  return Number(r?.n ?? 0);
}

export interface SpecReturnResult {
  route: 'ba' | 'architect' | 'ceo';
  taskId?: string;
  message: string;
}

export async function returnToSpecIn(
  ctx: Ctx,
  tx: Tx,
  cardIn: Row,
  agent: Row,
  opts: { missing: string[]; note?: string; question?: string },
): Promise<SpecReturnResult> {
  const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [cardIn.id])) as Row;
  const previous = await specReturnCount(tx, card.id);
  const wf = await loadWorkflowById(tx, card.workflow_version_id);
  const initial = wf?.definition.initialStage as string | undefined;
  const scope = projectScope(card.org_id, card.project_id);
  const actor = agentActor(agent.id);
  const what = missingText(opts.missing);
  await ctx.store.append(
    [
      {
        streamId: streamId.card(card.id),
        event: {
          type: 'CardReturnedForSpec',
          payload: {
            cardId: card.id,
            fromStage: card.stage as string,
            missing: opts.missing,
            agentId: agent.id as string,
            round: previous + 1,
          },
        },
        actor,
        scope,
      },
    ],
    { tx },
  );
  const owner = await splitOwner(tx, card);
  if (initial && card.stage !== initial)
    await moveCardIn(
      ctx,
      tx,
      owner,
      card,
      initial,
      `Missing ${what}: back to the BA to be specified before planning`,
      { actor, by: (agent.name as string | undefined) ?? 'the planner' },
    );
  const fresh = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [card.id])) as Row;

  let route: SpecReturnResult['route'] = 'ceo';
  let taskId: string | undefined;
  let why: string;
  if (previous === 0) {
    const done = await completeDraft(ctx, tx, card.org_id, owner, card.id, opts.missing, { actor });
    why = done.text;
    if (done.queued) {
      const task = await one(
        tx,
        `SELECT id FROM ba_tasks WHERE card_id=$1 AND kind='spec_card' AND status IN ('queued','running') LIMIT 1`,
        [card.id],
      );
      taskId = task?.id as string | undefined;
      route = /architect/.test(done.text) ? 'architect' : 'ba';
    }
  } else {
    why = `it already went to the BA once and still lacks ${what}`;
  }
  if (route === 'ceo') await needsSpecifyingItem(ctx, tx, card, fresh, why, false, true);

  const planNote = (opts.note ?? '').trim();
  const question = (opts.question ?? '').trim();
  const target =
    route === 'ceo' ? 'the CEO was told' : `it went to the ${route === 'ba' ? 'BA' : 'architect'}`;
  await ctx.store.append(
    [
      cardMessage(
        card,
        { kind: 'agent', agentId: agent.id },
        'system',
        [
          `${card.ref} lacks ${what}, so planning could not go on: ${target} (${why}).`,
          ...(planNote ? [`Planning note kept from ${agent.name ?? 'the planner'}: ${planNote}`] : []),
          ...(question ? [`Question kept from ${agent.name ?? 'the planner'}: ${question}`] : []),
        ].join('\n'),
        taskId ? { taskId } : undefined,
      ),
    ],
    { tx },
  );
  const message =
    route === 'ceo'
      ? `Recorded. ${card.ref} lacks ${what} and could not be completed by the BA: it is parked as a draft and the CEO was told. Finish now.`
      : `Recorded. ${card.ref} lacks ${what}, so it went back to the ${route === 'ba' ? 'BA' : 'architect'} to be specified instead of being planned. Your note is kept on the card thread; planning runs again once the fields are written. Finish now.`;
  return { route, ...(taskId ? { taskId } : {}), message };
}
