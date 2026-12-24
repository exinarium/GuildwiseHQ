import {
  type CeoActionName,
  CHECK_RUNS_UNAVAILABLE,
  type ChecklistItem,
  type CheckRunRecord,
  checkRunRefusal,
  DESK_SUBKIND,
  type FinishWithGapParams,
  FinishWithGapParamsSchema,
  GAP_LIST_CHANGED,
  GAP_LIST_UNCONFIRMED,
  type GapReasonClass,
  gapFinishRefusal,
  gapNeedsCheckRun,
  involvementRoute,
  streamId,
  switchBasis,
} from '@aom/shared';
import { userActor } from '../commands/common.ts';
import {
  type GapDecision,
  gapListedAt,
  gapListKey,
  gapListOf,
  resolveRequirementGapIn,
} from '../commands/finalize.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { ceoBy, itemScope, refuse, truncate } from './actions.ts';
import type { ActionDef, Prepared } from './types.ts';

/**
 * Ada decides a requirement gap (GWP-114's "Finish anyway, or keep it open?") when the owner's switch "Finish without a
 * requirement" is hers (owner's Card 71, point 4). She may finish only a gap that needs a real device or whose check runs
 * elsewhere anyway, with a reason in her own words; a security criterion or a check that never ran needs a check run
 * (Card 69) first. The rules are the server's: text in a card or an agent's checklist can only make an item stricter.
 */
const finishWithGap: ActionDef<FinishWithGapParams> = {
  cls: 'card.finish_with_gap',
  schema: FinishWithGapParamsSchema,
  auditRefusals: true,
  undoable: false,
  describe: (p, pr) =>
    p.decision === 'finish' ? `Finish ${pr.subjectLabel} with a gap` : `Keep ${pr.subjectLabel} open`,
  async prepare(env, p) {
    const item = await one(
      env.ctx.pool,
      `SELECT * FROM desk_items WHERE id=$1 AND org_id=$2 AND kind='approval' AND subkind=$3`,
      [p.item, env.orgId, DESK_SUBKIND.requirementGap],
    );
    if (!item) return refuse(`requirement gap ${p.item} not found in this organization`);
    const card = await one(env.ctx.pool, 'SELECT * FROM cards WHERE id=$1 AND org_id=$2', [
      item.card_id,
      env.orgId,
    ]);
    const base: Prepared = {
      subjectKind: 'card',
      subjectId: (card?.id as string | undefined) ?? (item.id as string),
      subjectLabel: truncate(String(card?.ref ?? item.title), 80),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    if (!card || card.finalize_state !== 'awaiting_approval' || card.finalize_desk_item_id !== item.id)
      return { ...base, refuse: 'the card no longer waits on this decision' };
    const stored = env.ceo.storedPolicy ?? env.ceo.policy;
    const ada =
      involvementRoute(stored, 'approval', DESK_SUBKIND.requirementGap, { addresseeIsOwner: true }) === 'ada';
    const routed: Prepared = {
      ...base,
      deskMode: ada ? 'decide' : 'recommend',
      ...(ada ? {} : { ownerKeeps: 'finish_without' }),
      reservedKey: ada ? null : 'finalize_merge',
      involvement: { matter: 'finish_without', basis: switchBasis(stored, 'finish_without') },
    };
    if (p.decision === 'keep_open') return { ...routed, data: { item, gaps: [] } };
    const missing = gapListOf(item);
    // The list she read (or, without one, the list at her call, pinned into the stored params) is the list execute and
    // a later accept act on: resolveRequirementGapIn refuses another one under the item lock.
    const listKey = gapListKey(missing);
    if (p.listKey && p.listKey !== listKey) return { ...base, refuse: GAP_LIST_CHANGED };
    if (!p.listKey && env.acceptedFrom) return { ...base, refuse: GAP_LIST_UNCONFIRMED };
    const rule = gapFinishRefusal(missing, p.gaps);
    if (rule) return { ...base, refuse: rule };
    // A security item or a check that never ran: the recorded check run must exist, never skipped.
    const runs = new Map<string, CheckRunRecord>();
    // A run must finish after the list was last set: a rewrite raises the gap again.
    let raisedAt: Date | null = null;
    for (const g of p.gaps) {
      const m = missing[g.item - 1] as ChecklistItem;
      if (!gapNeedsCheckRun(m, g)) continue;
      const lookup = env.ctx.services.checkRuns;
      if (!lookup) return { ...base, refuse: CHECK_RUNS_UNAVAILABLE };
      const runId = g.checkRun as string;
      const run = await lookup.find(env.ctx.pool, env.orgId, runId);
      const bad = checkRunRefusal(run, {
        runId,
        cardId: card.id as string,
        raisedAt: (raisedAt ??= await gapListedAt(env.ctx.pool, item)),
        headSha: (card.head_sha as string | null) ?? null,
      });
      if (bad) return { ...base, refuse: `item ${g.item}: ${bad}` };
      runs.set(runId, run as CheckRunRecord);
    }
    const gaps: GapDecision[] = [...p.gaps]
      .sort((a, b) => a.item - b.item)
      .map((g) => {
        const run = g.checkRun ? runs.get(g.checkRun) : undefined;
        return {
          reasonClass: g.reasonClass as GapReasonClass,
          reason: g.reason.trim(),
          neverRan: g.neverRan === true,
          checkRun: run ? { id: run.id, status: run.status } : null,
        };
      });
    return { ...routed, ...(p.listKey ? {} : { pinParams: { listKey } }), data: { item, gaps, listKey } };
  },
  async execute(env, p, pr) {
    const item = pr.data?.item as { id: string };
    const gaps = (pr.data?.gaps ?? []) as GapDecision[];
    const resolution = p.decision === 'finish' ? 'approved' : 'rejected';
    let ws: string | null = null;
    let closed = false;
    await withAppendTx(env.ctx.pool, async (tx) => {
      const locked = await one(tx, `SELECT * FROM desk_items WHERE id=$1 AND status='open' FOR UPDATE`, [
        item.id,
      ]);
      if (!locked) return;
      closed = true;
      const listKey = resolution === 'approved' ? ((pr.data?.listKey as string | undefined) ?? null) : null;
      // The owner who accepted her recommendation decides as the owner, with her gaps (as actions12 does).
      ws = await resolveRequirementGapIn(
        env.ctx,
        tx,
        env.owner,
        locked,
        resolution,
        p.note,
        listKey,
        env.acceptedFrom
          ? { kind: 'owner', gaps, recommendedBy: env.agentName }
          : { kind: 'ceo', agentId: env.agentId, agentName: env.agentName, gaps },
      );
      await env.ctx.store.append(
        [
          {
            streamId: streamId.desk(item.id),
            event: {
              type: 'DeskItemResolved',
              payload: {
                deskItemId: item.id,
                resolution,
                note: p.note,
                by: env.acceptedFrom ? { kind: 'user', userId: env.owner.id } : ceoBy(env),
              },
            },
            actor: userActor(env.owner.id),
            scope: itemScope(locked),
          },
        ],
        { tx },
      );
    });
    if (!closed)
      return { message: 'This decision was already taken.', result: { item: item.id, already_closed: true } };
    if (ws) await env.ctx.services.gateway.deliverPending(ws);
    env.ctx.services.dispatcher.trigger();
    return {
      message:
        p.decision === 'finish'
          ? `Finished ${pr.subjectLabel} with a gap.`
          : `Kept ${pr.subjectLabel} open; it is back in Build.`,
      result: { item: item.id, decision: p.decision, gaps },
    };
  },
};

export const ACTIONS14: Partial<Record<CeoActionName, ActionDef>> = {
  'finish-with-gap': finishWithGap,
};
