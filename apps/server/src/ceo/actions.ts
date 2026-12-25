import { randomUUID } from 'node:crypto';
import {
  type ActionClass,
  CEO_DECISION_SUBKIND,
  type CeoActionName,
  ceoLimitText,
  DEPENDENCY_CANCELLED_SUBKIND,
  DESK_SUBKIND,
  type DeskActor,
  DevopsRepairFlagSchema,
  deskMode,
  effectiveSwitch,
  involvementReservedKey,
  NEEDS_SPLIT_QUESTION_SUBKIND,
  type RepairRequest,
  streamId,
  TESTER_LOOP_OPTIONS,
  WORKING_BRANCH_SUBKIND,
} from '@aom/shared';
import { z } from 'zod';
import { loadVisibleCard } from '../authz/scope.ts';
import { cancelCardIn, patchCard, releaseBackoff, releaseCard } from '../commands/cards.ts';
import { agentActor, cardMessage, orgScope, projectScope, userActor } from '../commands/common.ts';
import {
  adaDecisionRefusal,
  dependencyCancelledAnswered,
  requestBranchRebuild,
} from '../commands/dependency-decisions.ts';
import { MAX_CONFLICT_ATTEMPTS } from '../commands/conflict-attempts.ts';
import { needsSplitQuestionAnswered } from '../commands/design-size.ts';
import { createDevOpsRequestIn, devopsAgentOn, parseRequestedRepair } from '../commands/devops.ts';
import { cardThreadNote } from '../commands/devops-ada.ts';
import {
  environmentGateRefusal,
  environmentProblemGate,
  environmentQuestionAnswered,
  problemOfText,
} from '../commands/env-questions.ts';
import { mergedAnswerNotes } from '../commands/escalation.ts';
import { runHygieneForConfirmedRepo, workingBranchAnsweredEvents } from '../commands/hygiene.ts';
import {
  advanceLanes,
  laneResumedEvents,
  MERGE_CHECK_PAUSED_SUBKIND,
} from '../commands/merge-check-queue.ts';
import { ceoArbitrationRefusal } from '../commands/stop-loss.ts';
import { testerLoopAnswered } from '../commands/tester-loop.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { NO_PROJECT_VAULT, projectVault } from '../delivery/recipes.ts';
import { conflict, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { platformDevopsGuard } from '../platform-team/devops-guard.ts';
import { designHoldsKeptForAda } from './design-hold.ts';
import type { ActionDef, ActionEnv, Prepared } from './types.ts';

export const itemScope = (item: Row) =>
  item.project_id ? projectScope(item.org_id, item.project_id) : orgScope(item.org_id);

export const truncate = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** How a message looks on a desk item or a thread: the CEO's own identity. */
export const ceoBy = (env: Pick<ActionEnv, 'agentId'>): DeskActor => ({
  kind: 'agent',
  agentId: env.agentId,
  role: 'ceo',
});

/** Appends in its own transaction; with `openItem` the desk item must still be open (row locked): nobody answered meanwhile. */
export async function appendLocked(env: ActionEnv, events: AppendInput[], openItem?: string): Promise<void> {
  await withAppendTx(env.ctx.pool, async (tx) => {
    if (openItem) {
      const cur = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 FOR UPDATE', [openItem]);
      if (cur?.status !== 'open')
        throw conflict('already_closed', `this item is already ${cur?.status ?? 'gone'}`);
    }
    await env.ctx.store.append(events, { tx });
  });
}

export const refuse = (message: string): Prepared => ({
  subjectKind: '',
  subjectId: '',
  subjectLabel: '',
  refuse: message,
});

/** The desk item of this organization (held items included: the CEO triages those). */
export async function deskItem(tx: Queryable, orgId: string, id: string): Promise<Row | undefined> {
  return one(
    tx,
    `SELECT d.*, c.ref AS card_ref, c.owner_user_id AS card_owner, c.decision_policy AS card_policy,
            o.owner_user_id AS org_owner
       FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id JOIN organizations o ON o.id = d.org_id
      WHERE d.id=$1 AND d.org_id=$2`,
    [id, orgId],
  );
}

export async function cardOf(tx: Queryable, env: ActionEnv, ref: string) {
  try {
    const card = (await loadVisibleCard(tx, env.owner.id, ref)).card;
    // The owner may see cards of other organizations too: the CEO acts inside its own.
    return card.org_id === env.orgId ? card : undefined;
  } catch {
    return undefined;
  }
}

export async function agentByName(tx: Queryable, orgId: string, name: string): Promise<Row | undefined> {
  return one(tx, `SELECT * FROM agents WHERE org_id=$1 AND (lower(name)=lower($2) OR id::text=$2)`, [
    orgId,
    name,
  ]);
}

// ------------------------------------------------------------------------------------------------ answers

/** Items that park a card in a loop: the CEO releases them on the evidence of the card itself. */
export const LOOP_RELEASE_SUBKINDS: readonly string[] = [
  DESK_SUBKIND.loopParked,
  // a cancelled dependency is decided from the two cards themselves, not from a ledger entry (owner decision, GWP-613)
  DEPENDENCY_CANCELLED_SUBKIND,
  DESK_SUBKIND.repeatQuestion,
  DESK_SUBKIND.stopLoss,
  DESK_SUBKIND.testerLoop,
  DESK_SUBKIND.loopBackoff,
  DESK_SUBKIND.repeatLoop,
];

const AnswerP = z
  .object({
    item: z.uuid(),
    option: z.string().max(40).optional(),
    text: z.string().trim().max(20000).optional(),
  })
  .refine((p) => p.option || p.text, { message: 'give --option or --text' });

const answer: ActionDef<z.infer<typeof AnswerP>> = {
  cls: 'desk.answer_question',
  // An answer that performs its action (tester loop, needs-split question) returns no inverse: never lifted.
  undoable: (_p, pr) => {
    const sub = (pr.data?.item as { subkind?: string } | undefined)?.subkind;
    return (
      sub !== DESK_SUBKIND.testerLoop &&
      sub !== NEEDS_SPLIT_QUESTION_SUBKIND &&
      sub !== MERGE_CHECK_PAUSED_SUBKIND &&
      sub !== DEPENDENCY_CANCELLED_SUBKIND
    );
  },
  schema: AnswerP,
  describe: (p, pr) =>
    `Answer "${pr.subjectLabel}" with ${p.option ? `option ${p.option}` : `"${truncate(p.text ?? '', 80)}"`}`,
  async prepare(env, p) {
    const tx = env.ctx.pool;
    const item = await deskItem(tx, env.orgId, p.item);
    if (!item) return refuse('that desk item does not exist');
    const base = {
      subjectKind: 'desk',
      subjectId: item.id as string,
      subjectLabel: truncate(item.title, 120),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    if (item.kind !== 'question' && item.kind !== 'escalation')
      return { ...base, refuse: 'approvals and alerts are resolved, not answered' };
    // An approval step is decided with the step's own action, which also closes the step on the card.
    if (item.subkind === DESK_SUBKIND.approvalStep)
      return {
        ...base,
        refuse: 'an approval step is not answered: decide it with approve-step (approve or send back)',
      };
    if (p.option && !(item.options as Array<{ id: string }>).some((o) => o.id === p.option))
      return { ...base, refuse: `option ${p.option} is not one of the item's options` };
    // An environment problem is the owner's: only they say it is fixed or send it to DevOps.
    // Unless the owner handed that kind to Ada (the environment-problem switch).
    if (
      item.subkind === DESK_SUBKIND.environmentProblem &&
      effectiveSwitch(env.ceo.policy, 'environment_problem') === 'owner'
    )
      return {
        ...base,
        refuse: 'an environment problem is decided by the owner on the desk, not by the CEO',
      };
    // The CEO's extension limit is enforced here, not only by routing: past it the owner decides.
    if (
      item.card_id &&
      (item.subkind === DESK_SUBKIND.stopLoss || item.subkind === DESK_SUBKIND.testerLoop)
    ) {
      const why = await ceoArbitrationRefusal(tx, item.card_id as string, item.subkind as string, env.orgId);
      if (why) return { ...base, refuse: why };
    }
    // The cancel option of a tester-loop question cancels the card: the owner's `card.cancel` policy applies to it too.
    if (
      item.subkind === DESK_SUBKIND.testerLoop &&
      p.option === TESTER_LOOP_OPTIONS.cancel &&
      (env.ceo.policy.classes['card.cancel']?.mode ?? 'recommend') !== 'decide'
    )
      return {
        ...base,
        refuse: `option '${TESTER_LOOP_OPTIONS.cancel}' cancels the card, and the owner's policy does not let you decide card cancellations (card.cancel is ${env.ceo.policy.classes['card.cancel']?.mode ?? 'recommend'}). Recommend it to the owner instead (recommend the cancel action on the card), or choose another option.`,
      };
    // A cancelled dependency: each option is checked against the owner's policy for what it does (card.order, card.move,
    // card.cancel and the mass-cancel rule); outside it the owner decides on Ada's recommendation.
    const dependencyRefusal = await adaDecisionRefusal(tx, env.ceo.policy, item, p.option, p.text ?? '');
    if (dependencyRefusal) return { ...base, refuse: dependencyRefusal };
    // A card owned by someone else than the organization Owner with "owner only": that person decides.
    const foreignOwner =
      item.card_policy === 'owner_only' && item.card_owner && item.card_owner !== item.org_owner;
    // Which branch a repository works on is routine: when the owner delegated it (the default) the CEO decides it from
    // the question alone, no cited ledger entry needed; every such decision shows on the desk for review.
    const branchDelegated =
      item.subkind === WORKING_BRANCH_SUBKIND && env.ceo.policy.delegated.includes('working_branch');
    const tableMode = deskMode(env.ceo.policy, item.kind, item.subkind);
    return {
      ...base,
      deskMode: foreignOwner
        ? 'recommend'
        : (branchDelegated || (!!item.held_for && item.triage === 'pending')) && tableMode === 'recommend'
          ? 'decide'
          : tableMode,
      reservedKey: involvementReservedKey(env.ceo.policy, item.kind, item.subkind),
      // The card's own owner decides: "go with your recommendations" does not overrule them.
      ...(foreignOwner ? { ownerKeeps: 'card_owner' } : {}),
      // A loop, a park or a stop-loss is released from what the card shows (its thread, handoffs, usage), not from a cited
      // ledger entry: the CEO acts on it without one (owner decision, 22 Oct).
      // An environment problem the owner handed to Ada (the switch, checked above) is a fact of the machine, not a matter of
      // precedent: there is no ledger entry to cite.
      needsEvidence:
        !branchDelegated &&
        !LOOP_RELEASE_SUBKINDS.includes(item.subkind) &&
        item.subkind !== DESK_SUBKIND.environmentProblem,
      // A re-raised problem is a new desk item with the same subject key: that key is the situation.
      ...(item.subject_key ? { situation: `desk:${truncate(String(item.subject_key), 150)}` } : {}),
      data: { item },
    };
  },
  async execute(env, p, pr) {
    const item = pr.data?.item as Row;
    const tx = env.ctx.pool;
    const blocked = await rows<{ card_id: string }>(
      tx,
      `SELECT b.card_id FROM card_blockers b JOIN cards c ON c.id = b.card_id
        WHERE b.desk_item_id = $1 AND c.status = 'blocked'
          AND NOT EXISTS (SELECT 1 FROM card_blockers o WHERE o.card_id = b.card_id AND o.desk_item_id <> $1)`,
      [item.id],
    );
    const optionLabel = p.option
      ? (item.options as Array<{ id: string; label: string }>).find((o) => o.id === p.option)?.label
      : undefined;
    const text = (p.text?.trim() || optionLabel || p.option) as string;
    const entryId = randomUUID();
    // An answer that performs its action (tester loop, needs-split question): re-opening the question would not undo it.
    const performsAction =
      item.subkind === DESK_SUBKIND.testerLoop ||
      item.subkind === DEPENDENCY_CANCELLED_SUBKIND ||
      item.subkind === NEEDS_SPLIT_QUESTION_SUBKIND ||
      item.subkind === DESK_SUBKIND.environmentProblem ||
      item.subkind === MERGE_CHECK_PAUSED_SUBKIND;
    const by = ceoBy(env);
    const events: AppendInput[] = [
      {
        streamId: streamId.desk(item.id),
        event: {
          type: 'QuestionAnswered',
          payload: {
            deskItemId: item.id,
            answer: text,
            ...(p.option ? { answerOption: p.option } : {}),
            answeredBy: by,
            ledgerEntryId: entryId,
            unblockedCardIds: blocked.map((b) => b.card_id),
          },
        },
        actor: userActor(env.owner.id),
        scope: itemScope(item),
      },
      {
        streamId: streamId.ledger(entryId),
        event: {
          type: 'LedgerEntryAdded',
          payload: {
            entryId,
            scope: 'feature',
            ...(item.project_id ? { projectId: item.project_id } : {}),
            ...(item.card_id ? { cardId: item.card_id } : {}),
            title: truncate(item.title, 120),
            body: `Question: ${String(item.title).trim()}\n\nAnswer (CEO decision, ${env.agentName}): ${text}`,
            tags: ['ceo-decision'],
            sourceDeskItemId: item.id,
          },
        },
        actor: userActor(env.owner.id),
        scope: itemScope(item),
      },
    ];
    const card = item.card_id ? await one(tx, 'SELECT * FROM cards WHERE id=$1', [item.card_id]) : undefined;
    if (card)
      events.push(
        cardMessage(card, { kind: 'agent', agentId: env.agentId }, 'answer', `CEO decision: ${text}`, {
          deskItemId: item.id,
          answeredBy: `${env.agentName} (ceo)`,
        }),
      );
    events.push(
      ...(await mergedAnswerNotes(
        tx as unknown as Tx, // reads only
        item,
        blocked.map((b) => b.card_id),
        { kind: 'agent', agentId: env.agentId },
        text,
        { answeredBy: `${env.agentName} (ceo)` },
      )),
    );
    // A working-branch answer also stores the branch on the repository, exactly as the owner's own answer would.
    if (item.subkind === WORKING_BRANCH_SUBKIND) {
      const hygieneRepo = await withAppendTx(env.ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 FOR UPDATE', [item.id]);
        if (cur?.status !== 'open')
          throw conflict('already_closed', `this item is already ${cur?.status ?? 'gone'}`);
        const b = await workingBranchAnsweredEvents(tx, item, env.owner, {
          answer: text,
          optionId: p.option,
        });
        await env.ctx.store.append([...events, ...b.events], { tx });
        return b.hygieneForRepo;
      });
      if (hygieneRepo) await runHygieneForConfirmedRepo(env.ctx, hygieneRepo);
    } else if (item.subkind === DESK_SUBKIND.testerLoop) {
      // The tester loop: the option performs its action in the answer's transaction (bug card, back to the tester, cancel).
      await withAppendTx(env.ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 FOR UPDATE', [item.id]);
        if (cur?.status !== 'open')
          throw conflict('already_closed', `this item is already ${cur?.status ?? 'gone'}`);
        await env.ctx.store.append(events, { tx });
        await testerLoopAnswered(env.ctx, tx, item, p.option, text, {
          user: env.owner,
          actor: userActor(env.owner.id),
          author: { kind: 'agent', agentId: env.agentId },
        });
      });
    } else if (item.subkind === DEPENDENCY_CANCELLED_SUBKIND) {
      // A cancelled dependency: the option performs its action in the answer's transaction (within the limits checked above).
      await withAppendTx(env.ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 FOR UPDATE', [item.id]);
        if (cur?.status !== 'open')
          throw conflict('already_closed', `this item is already ${cur?.status ?? 'gone'}`);
        await env.ctx.store.append(events, { tx });
        await dependencyCancelledAnswered(
          env.ctx,
          tx,
          item,
          p.option,
          text,
          {
            user: env.owner,
            actor: userActor(env.owner.id),
            author: { kind: 'agent', agentId: env.agentId },
            by: { kind: 'agent', agentId: env.agentId },
          },
          {
            cancel: async (b, reason) => {
              await cancelCardIn(env.ctx, tx, env.owner, b, reason, { actor: agentActor(env.agentId) });
            },
            rebuild: (b, decision) => requestBranchRebuild(env.ctx, tx, b, decision, agentActor(env.agentId)),
          },
        );
      });
    } else if (item.subkind === DESK_SUBKIND.environmentProblem) {
      // An environment problem Ada answers (the owner handed that kind to her): "Let DevOps fix it" files the request as hers.
      await withAppendTx(env.ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 FOR UPDATE', [item.id]);
        if (cur?.status !== 'open')
          throw conflict('already_closed', `this item is already ${cur?.status ?? 'gone'}`);
        await env.ctx.store.append(events, { tx });
        await environmentQuestionAnswered(
          env.ctx,
          tx,
          item,
          p.option,
          text,
          {
            user: env.owner,
            actor: userActor(env.owner.id),
            agent: { id: env.agentId, name: env.agentName },
          },
          blocked.map((b) => b.card_id),
        );
      });
    } else if (item.subkind === NEEDS_SPLIT_QUESTION_SUBKIND) {
      // The architect's needs-split question: split sends the card back to the BA, build completes the design.
      await withAppendTx(env.ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 FOR UPDATE', [item.id]);
        if (cur?.status !== 'open')
          throw conflict('already_closed', `this item is already ${cur?.status ?? 'gone'}`);
        await env.ctx.store.append(events, { tx });
        await needsSplitQuestionAnswered(env.ctx, tx, item, p.option, text, {
          user: env.owner,
          actor: userActor(env.owner.id),
          name: `${env.agentName} (CEO)`,
        });
      });
    } else if (item.subkind === MERGE_CHECK_PAUSED_SUBKIND) {
      // A paused merge check ("It is fixed: test again"): the lane goes on, exactly as the owner's own answer would.
      const resumed = await withAppendTx(env.ctx.pool, async (tx) => {
        const cur = await one(tx, 'SELECT status FROM desk_items WHERE id=$1 FOR UPDATE', [item.id]);
        if (cur?.status !== 'open')
          throw conflict('already_closed', `this item is already ${cur?.status ?? 'gone'}`);
        const lane = await laneResumedEvents(tx, item);
        await env.ctx.store.append([...events, ...lane], { tx });
        return lane.length > 0;
      });
      if (resumed)
        await advanceLanes(env.ctx).catch((err) =>
          env.ctx.log.warn({ err }, 'merge-check lanes not advanced'),
        );
    } else await appendLocked(env, events, item.id);
    env.ctx.services.dispatcher.trigger();
    return {
      message: `Answered. ${blocked.length ? `${blocked.length} card(s) go back to the queue. ` : ''}${performsAction ? '' : 'The owner can undo it.'}`,
      result: {
        itemId: item.id,
        unblocked: blocked.map((b) => b.card_id),
        ledgerEntryId: entryId,
        answer: text,
      },
      // A tester-loop answer performs its action (bug card, rework, cancel): re-opening the question would not undo that.
      ...(performsAction
        ? {}
        : {
            inverse: {
              kind: 'compensating' as const,
              action: 'reopen-question' as const,
              params: { item: item.id, unblocked: blocked.map((b) => b.card_id) },
              preconditions: { itemStatus: 'answered' },
              label: 'Re-open the question',
            },
          }),
    };
  },
};

// ------------------------------------------------------------------------------------- triage and notices

/**
 * Why a held item may not be dismissed or merged by the CEO, or undefined when it may. Only an alert that blocks no card
 * is closed by triage; anything else is closed by the action that performs it, else the card stays blocked, the approval
 * step stays open or the computer keeps waiting while the item is gone from every desk.
 */
export async function heldTriageRefusal(tx: Queryable, item: Row): Promise<string | undefined> {
  if (item.kind === 'approval')
    return item.subkind === 'devops'
      ? 'a DevOps approval is not dismissed: decide it with approve-devops (approve or deny)'
      : 'an approval is not dismissed: it needs a decision, not triage';
  if (item.subkind === 'recipe_approval')
    return 'a recipe approval is not dismissed: decide it with approve-recipe, or leave it for the owner';
  if (item.subkind === 'deploy_release')
    return 'a waiting release is not dismissed: release it with release-test, or leave it for the owner';
  if (item.subkind === DESK_SUBKIND.approvalStep)
    return 'an approval step is not dismissed: decide it with approve-step (approve or send back)';
  if (item.kind !== 'alert')
    return `a ${item.kind} is not dismissed: answer it (answer, with an option or a text) so the work it holds goes on`;
  const blocksCard = await one(tx, 'SELECT 1 FROM card_blockers WHERE desk_item_id=$1 LIMIT 1', [item.id]);
  if (item.blocking || blocksCard)
    return 'this alert blocks a card: acknowledge it with resolve-notice, which releases the card, instead of dismissing it';
  return undefined;
}

const TriageP = z.object({
  item: z.uuid(),
  do: z.enum(['dismiss', 'annotate', 'merge']),
  note: z.string().trim().max(4000).optional(),
  into: z.uuid().optional(),
});

const triage: ActionDef<z.infer<typeof TriageP>> = {
  cls: 'desk.triage',
  schema: TriageP,
  describe: (p, pr) => `${p.do} "${pr.subjectLabel}"`,
  async prepare(env, p) {
    const tx = env.ctx.pool;
    const item = await deskItem(tx, env.orgId, p.item);
    if (!item) return refuse('that desk item does not exist');
    const base = {
      subjectKind: 'desk',
      subjectId: item.id as string,
      subjectLabel: truncate(item.title, 120),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    if (item.subkind === CEO_DECISION_SUBKIND)
      return { ...base, refuse: 'this is one of your own decisions: the owner reviews it' };
    const heldForAda = !!item.held_for && item.triage === 'pending';
    // An annotate passes a held item to the owner's Desk: a design approval held for Ada at hands-off is hers to decide.
    if (p.do === 'annotate' && heldForAda && (await designHoldsKeptForAda(tx, [item.id as string])).size > 0)
      return { ...base, refuse: 'at hands-off you decide designs: approve or send back with approve-step' };
    if (p.do !== 'annotate' && heldForAda) {
      // A held item that waits for an answer is closed by the action that performs it (it unblocks the card, closes the
      // approval step or answers the computer): dismissing or merging it would leave the card or the request waiting with
      // nobody to answer it.
      const why = await heldTriageRefusal(tx, item);
      if (why) return { ...base, refuse: why };
    } else if (p.do !== 'annotate' && (item.kind !== 'alert' || item.blocking || item.pinned))
      return { ...base, refuse: 'only plain alerts can be dismissed or merged; this one needs the owner' };
    if (p.do === 'merge') {
      if (item.triage !== 'pending') return { ...base, refuse: 'only held items can be merged' };
      const into = p.into ? await deskItem(tx, env.orgId, p.into) : undefined;
      if (!into || into.status !== 'open' || into.id === item.id)
        return { ...base, refuse: '"into" must be another open item' };
    }
    return {
      ...base,
      deskMode: heldForAda ? 'decide' : deskMode(env.ceo.policy, item.kind, item.subkind),
      reservedKey: involvementReservedKey(env.ceo.policy, item.kind, item.subkind),
      data: { item },
      ...(heldForAda
        ? {
            involvement: {
              matter: `section3:${item.subkind ?? item.kind}`.slice(0, 80),
              basis: 'level' as const,
            },
          }
        : {}),
    };
  },
  async execute(env, p, pr) {
    const item = pr.data?.item as Row;
    const by = ceoBy(env);
    const held = item.triage === 'pending';
    const events: AppendInput[] = [];
    if (held) {
      events.push({
        streamId: streamId.desk(item.id),
        event: {
          type: 'DeskItemTriaged',
          payload: {
            deskItemId: item.id,
            outcome: p.do === 'annotate' ? 'passed' : p.do === 'dismiss' ? 'dismissed' : 'merged',
            ...(p.note ? { note: p.note } : {}),
            ...(p.into ? { intoDeskItemId: p.into } : {}),
            by,
          },
        },
        actor: userActor(env.owner.id),
        scope: itemScope(item),
      });
    } else if (p.do === 'dismiss') {
      events.push({
        streamId: streamId.desk(item.id),
        event: {
          type: 'DeskItemResolved',
          payload: { deskItemId: item.id, resolution: 'dismissed', ...(p.note ? { note: p.note } : {}), by },
        },
        actor: userActor(env.owner.id),
        scope: itemScope(item),
      });
    } else {
      events.push({
        streamId: streamId.desk(item.id),
        event: {
          type: 'DeskItemAnnotated',
          payload: { deskItemId: item.id, note: p.note ?? 'Seen by the CEO.', by, relatedDeskItemIds: [] },
        },
        actor: userActor(env.owner.id),
        scope: itemScope(item),
      });
    }
    await appendLocked(env, events, item.id);
    return { message: `Done (${p.do}).`, result: { itemId: item.id, did: p.do } };
  },
};

const ResolveP = z.object({ item: z.uuid(), note: z.string().trim().max(2000).optional() });
const resolveNotice: ActionDef<z.infer<typeof ResolveP>> = {
  cls: 'desk.resolve_notice',
  schema: ResolveP,
  describe: (_p, pr) => `Acknowledge "${pr.subjectLabel}"`,
  async prepare(env, p) {
    const tx = env.ctx.pool;
    const item = await deskItem(tx, env.orgId, p.item);
    if (!item) return refuse('that desk item does not exist');
    const base = {
      subjectKind: 'desk',
      subjectId: item.id as string,
      subjectLabel: truncate(item.title, 120),
    };
    if (item.status !== 'open') return { ...base, refuse: `this item is already ${item.status}` };
    if (item.subkind === CEO_DECISION_SUBKIND)
      return { ...base, refuse: 'this is one of your own decisions: the owner reviews it' };
    const heldForAda = !!item.held_for && item.triage === 'pending';
    if (heldForAda && (item.subkind === 'recipe_approval' || item.subkind === 'deploy_release'))
      return {
        ...base,
        refuse:
          item.subkind === 'recipe_approval'
            ? 'acknowledging does not approve the recipe: decide it with approve-recipe, or leave it for the owner'
            : 'acknowledging does not release the run: release it with release-test, or leave it for the owner',
      };
    if (item.kind !== 'alert' || (item.blocking && !heldForAda))
      return { ...base, refuse: 'only non-blocking alerts can be acknowledged' };
    return {
      ...base,
      deskMode: heldForAda ? 'decide' : deskMode(env.ceo.policy, item.kind, item.subkind),
      reservedKey: involvementReservedKey(env.ceo.policy, item.kind, item.subkind),
      data: { item },
      ...(heldForAda
        ? {
            involvement: {
              matter: `section3:${item.subkind ?? item.kind}`.slice(0, 80),
              basis: 'level' as const,
            },
          }
        : {}),
    };
  },
  async execute(env, p, pr) {
    const item = pr.data?.item as Row;
    await appendLocked(
      env,
      [
        {
          streamId: streamId.desk(item.id),
          event: {
            type: 'DeskItemResolved',
            payload: {
              deskItemId: item.id,
              resolution: 'acknowledged',
              ...(p.note ? { note: p.note } : {}),
              by: ceoBy(env),
            },
          },
          actor: userActor(env.owner.id),
          scope: itemScope(item),
        },
      ],
      item.id,
    );
    return { message: 'Acknowledged.', result: { itemId: item.id } };
  },
};

// ---------------------------------------------------------------------------------------------- cards

const CardP = z.object({ card: z.string().min(1).max(40), note: z.string().trim().max(1000).optional() });

function cardPrepare(
  needs: (c: Row) => string | undefined,
): (env: ActionEnv, p: z.infer<typeof CardP>) => Promise<Prepared> {
  return async (env, p) => {
    const tx = env.ctx.pool;
    const card = await cardOf(tx, env, p.card);
    if (!card) return refuse(`card ${p.card} not found`);
    const base = {
      subjectKind: 'card',
      subjectId: card.id as string,
      subjectLabel: `${card.ref} ${truncate(card.title, 80)}`,
    };
    const why = needs(card);
    return why ? { ...base, refuse: why } : { ...base, data: { card } };
  };
}

const release: ActionDef<z.infer<typeof CardP>> = {
  cls: 'card.release',
  schema: CardP,
  describe: (_p, pr) => `Release the claim on ${pr.subjectLabel} (back to the queue)`,
  prepare: cardPrepare((c) => (c.claim_id ? undefined : 'the card is not claimed')),
  async execute(env, p, pr) {
    const card = pr.data?.card as Row;
    await releaseCard(env.ctx, env.owner, card.id, p.note ?? 'released by the CEO');
    return { message: `${card.ref} is back in the queue.`, result: { cardId: card.id } };
  },
};

const releaseBackoffAction: ActionDef<z.infer<typeof CardP>> = {
  cls: 'card.release_backoff',
  schema: CardP,
  describe: (_p, pr) => `End the back-off of ${pr.subjectLabel}`,
  prepare: cardPrepare((c) =>
    c.retry_after && c.retry_episode_id ? undefined : 'the card is not in back-off',
  ),
  async execute(env, p, pr) {
    const card = pr.data?.card as Row;
    await releaseBackoff(env.ctx, env.owner, card.id, p.note ?? 'released by the CEO');
    env.ctx.services.dispatcher.trigger();
    return { message: `${card.ref} can be dispatched again.`, result: { cardId: card.id } };
  },
};

const PriorityP = z.object({ card: z.string().min(1).max(40), to: z.coerce.number().int().min(1).max(9) });
const priority: ActionDef<z.infer<typeof PriorityP>> = {
  cls: 'card.reprioritise',
  undoable: true,
  schema: PriorityP,
  describe: (p, pr) => `Set the priority of ${pr.subjectLabel} to ${p.to}`,
  async prepare(env, p) {
    const tx = env.ctx.pool;
    const card = await cardOf(tx, env, p.card);
    if (!card) return refuse(`card ${p.card} not found`);
    const base = {
      subjectKind: 'card',
      subjectId: card.id as string,
      subjectLabel: `${card.ref} ${truncate(card.title, 80)}`,
    };
    if (['cancelled'].includes(card.status)) return { ...base, refuse: 'a cancelled card takes no priority' };
    if (card.priority === p.to) return { ...base, refuse: `the priority is already ${p.to}` };
    return { ...base, data: { card } };
  },
  async execute(env, p, pr) {
    const card = pr.data?.card as Row;
    await patchCard(env.ctx, env.owner, card.id, { priority: p.to });
    return {
      message: `${card.ref} priority ${card.priority} -> ${p.to}.`,
      result: { cardId: card.id, from: card.priority, to: p.to },
      inverse: {
        kind: 'inverse',
        action: 'priority',
        params: { card: card.id, to: card.priority },
        preconditions: { priority: p.to },
        label: `Set the priority back to ${card.priority}`,
      },
    };
  },
};

const MessageP = z.object({ card: z.string().min(1).max(40), text: z.string().trim().min(1).max(4000) });
const message: ActionDef<z.infer<typeof MessageP>> = {
  cls: 'message.agent',
  schema: MessageP,
  describe: (p, pr) => `Comment on ${pr.subjectLabel}: "${truncate(p.text, 80)}"`,
  async prepare(env, p) {
    const tx = env.ctx.pool;
    const card = await cardOf(tx, env, p.card);
    if (!card) return refuse(`card ${p.card} not found`);
    const sent = await one<{ n: string }>(
      tx,
      `SELECT count(*)::text AS n FROM ceo_actions WHERE org_id=$1 AND class='message.agent' AND status='done'
         AND subject_id=$2 AND created_at > $3`,
      [env.orgId, card.id, new Date(env.now.getTime() - 86_400_000)],
    );
    const cap = env.ceo.policy.limits.maxMessagesPerAgentPerDay;
    return {
      subjectKind: 'card',
      subjectId: card.id as string,
      subjectLabel: `${card.ref} ${truncate(card.title, 80)}`,
      limitReached:
        Number(sent?.n ?? 0) >= cap
          ? ceoLimitText('maxMessagesPerAgentPerDay', cap, { n: Number(sent?.n ?? 0), window: 'today' })
          : undefined,
      data: { card },
    };
  },
  async execute(env, p, pr) {
    const card = pr.data?.card as Row;
    await appendLocked(env, [
      cardMessage(card, { kind: 'agent', agentId: env.agentId }, 'comment', p.text, { viaCeo: true }),
    ]);
    return { message: 'Posted on the card thread.', result: { cardId: card.id } };
  },
};

// ------------------------------------------------------------------------------------------------ shifts

const ShiftP = z.object({ shift: z.uuid(), keepCard: z.coerce.boolean().optional() });

function shiftPrepare(): (env: ActionEnv, p: z.infer<typeof ShiftP>) => Promise<Prepared> {
  return async (env, p) => {
    const s = await one(
      env.ctx.pool,
      `SELECT s.*, c.ref AS card_ref, a.name AS agent_name FROM shifts s LEFT JOIN cards c ON c.id = s.card_id
         JOIN agents a ON a.id = s.agent_id WHERE s.id=$1 AND s.org_id=$2`,
      [p.shift, env.orgId],
    );
    if (!s) return refuse('shift not found');
    const base = {
      subjectKind: 'shift',
      subjectId: s.id as string,
      subjectLabel: `${s.agent_name}${s.card_ref ? ` on ${s.card_ref}` : ` (${s.kind})`}`,
    };
    if (s.status === 'ended') return { ...base, refuse: 'the shift has already ended' };
    // GWP-600: targetsSelf, so a woken CEO's attempt on its own shift is recorded by the owner-only floor
    if (s.kind === 'ceo' || s.agent_id === env.agentId)
      return {
        ...base,
        targetAgentId: s.agent_id as string,
        targetsSelf: true,
        refuse: 'the CEO does not stop its own shifts',
      };
    return { ...base, data: { shift: s } };
  };
}

const stopShift: ActionDef<z.infer<typeof ShiftP>> = {
  cls: 'shift.stop',
  schema: ShiftP,
  describe: (_p, pr) => `Stop the shift of ${pr.subjectLabel}`,
  prepare: shiftPrepare(),
  async execute(env, p, pr) {
    const s = pr.data?.shift as Row;
    const keep = p.keepCard === true && !!s.card_id;
    if (keep) await env.ctx.pool.query('UPDATE shifts SET stop_keep_card=true WHERE id=$1', [s.id]);
    const sent = env.ctx.services.gateway.stopShift(s.workstation_id, s.id, 'manager');
    return {
      message: sent ? 'Stop sent to the runner.' : 'The runner is not connected; the shift will be reaped.',
      result: { shiftId: s.id, sent },
    };
  },
};

const killTools: ActionDef<z.infer<typeof ShiftP>> = {
  cls: 'shift.stop',
  schema: ShiftP,
  describe: (_p, pr) => `Stop the running command of ${pr.subjectLabel}`,
  prepare: shiftPrepare(),
  async execute(env, _p, pr) {
    const s = pr.data?.shift as Row;
    const sent = env.ctx.services.gateway.killTools(s.workstation_id, s.id);
    return {
      message: sent ? 'Running commands killed; the shift goes on.' : 'The runner is not connected.',
      result: { shiftId: s.id, sent },
    };
  },
};

// ------------------------------------------------------------------------------------------------ agents

const AgentP = z.object({ agent: z.string().min(1).max(120), reason: z.string().max(500).optional() });

function agentPrepare(
  needs: (a: Row) => string | undefined,
): (env: ActionEnv, p: z.infer<typeof AgentP>) => Promise<Prepared> {
  return async (env, p) => {
    const a = await agentByName(env.ctx.pool, env.orgId, p.agent);
    if (!a) return refuse(`agent ${p.agent} not found`);
    const base = {
      subjectKind: 'agent',
      subjectId: a.id as string,
      subjectLabel: `${a.name} (${a.role_key})`,
      targetAgentId: a.id as string,
      targetsSelf: a.role_key === 'ceo',
    };
    if (a.status !== 'active') return { ...base, refuse: `${a.name} is ${a.status}` };
    if (a.is_devops) return { ...base, refuse: 'the DevOps engineer is not managed this way' };
    if (a.role_key === 'ceo') return { ...base, refuse: 'the CEO does not manage itself' };
    const why = needs(a);
    return why ? { ...base, refuse: why } : { ...base, data: { agent: a } };
  };
}

const pauseAgent: ActionDef<z.infer<typeof AgentP>> = {
  cls: 'agent.pause',
  undoable: true,
  schema: AgentP,
  describe: (p, pr) => `Pause ${pr.subjectLabel}${p.reason ? ` (${p.reason})` : ''}`,
  prepare: agentPrepare((a) => (a.paused_at ? 'the agent is already paused' : undefined)),
  async execute(env, p, pr) {
    const a = pr.data?.agent as Row;
    await appendLocked(env, [
      {
        streamId: streamId.agent(a.id),
        event: {
          type: 'AgentPaused',
          payload: { agentId: a.id, by: env.owner.id, reason: p.reason ?? 'paused by the CEO', viaCeo: true },
        },
        actor: userActor(env.owner.id),
        scope: orgScope(a.org_id),
      },
    ]);
    return {
      message: `${a.name} is paused: no new work; a running shift finishes.`,
      result: { agentId: a.id },
      inverse: {
        kind: 'inverse',
        action: 'resume-agent',
        params: { agent: a.id },
        preconditions: { paused: true },
        label: `Resume ${a.name}`,
      },
    };
  },
};

const resumeAgent: ActionDef<z.infer<typeof AgentP>> = {
  cls: 'agent.resume',
  undoable: true,
  schema: AgentP,
  describe: (_p, pr) => `Resume ${pr.subjectLabel}`,
  prepare: agentPrepare((a) => (a.paused_at ? undefined : 'the agent is not paused')),
  async execute(env, _p, pr) {
    const a = pr.data?.agent as Row;
    await appendLocked(env, [
      {
        streamId: streamId.agent(a.id),
        event: { type: 'AgentResumed', payload: { agentId: a.id, by: env.owner.id, viaCeo: true } },
        actor: userActor(env.owner.id),
        scope: orgScope(a.org_id),
      },
    ]);
    env.ctx.services.dispatcher.trigger();
    return {
      message: `${a.name} takes work again.`,
      result: { agentId: a.id },
      inverse: {
        kind: 'inverse',
        action: 'pause-agent',
        params: { agent: a.id },
        preconditions: { paused: false },
        label: `Pause ${a.name} again`,
      },
    };
  },
};

// ---------------------------------------------------------------------------------------------- devops

/** What DevOps is told about a recipe request, ahead of the CEO's own words (docs/design/ceo-front-door.md sections 9.2 and 10). */
export const recipeRequestPreamble = (projectKey: string): string =>
  [
    `This is a DELIVERY RECIPE request for project ${projectKey.toUpperCase()}. You draft the recipe; you never run a production deploy.`,
    '1. Write the files in a scratch folder: recipe.yaml (environments, targets, script, args, trigger, health, smoke, secrets BY NAME, envFile PATH, docker, releasedBy owner|ceo|auto, gate) and one executable script per environment.',
    '2. Script contract: the same steps every time; set -euo pipefail; wait for readiness with a deadline and exit non-zero with the reason; safe to run again (lock, detect "already deployed"); honour AOM_DEPLOY_DRY_RUN=1 (check inputs and access, print the plan, change nothing); optionally print one line `AOM-DEPLOY {"commit":"..","url":"..","version":".."}`. Inputs: AOM_DEPLOY_COMMIT, AOM_DEPLOY_CHECKOUT, AOM_DEPLOY_ENV, AOM_DEPLOY_TARGET, AOM_DEPLOY_DRY_RUN and the declared secrets as environment variables. No secret value ever goes in a file.',
    `3. Save it: \`aom recipe save --dir <scratch> --project ${projectKey.toUpperCase()}\` (the workstation copies it into the project vault and commits it).`,
    `4. Trial it: \`aom deploy trial --env <name> --project ${projectKey.toUpperCase()}\` then poll \`aom deploy status --project ${projectKey.toUpperCase()}\`. A trial of a non-production environment really runs; production only gets a dry run. Repair the scripts and save again until it passes.`,
    '5. Finish with `aom devops-done --summary` naming the recipe hash (from `aom deploy status`), what the trial showed and what is still open. The Owner approves the exact version with a button; until then nothing deploys from it.',
  ].join('\n');

const DESTRUCTIVE =
  /\b(delete|drop|destroy|wipe|purge|truncate|rm -rf|force[- ]?push|reset --hard|production|prod\b|deploy|release|rollback|migrate|sudo|format)\b/i;
/** The production words of DESTRUCTIVE: a reserved request that names one is refused as production work, not deletion. */
const PRODUCTION_WORK = /\b(production|prod|deploy|release|rollback)\b/i;

const DevopsP = z
  .object({
    /** The workstation by name; the CEO normally names a project or an environment instead. */
    workstation: z.string().min(1).max(120).optional(),
    /** A project key: its deploy target's workstation, else the Owner's DevOps-equipped workstation. */
    project: z.string().min(2).max(10).optional(),
    /** A deploy target (environment) name, within the project when one is given. */
    env: z.string().min(1).max(80).optional(),
    text: z.string().trim().min(3).max(4000),
    card: z.string().max(40).optional(),
    /** `recipe`: DevOps drafts the project's delivery recipe (scripts, a trial run) with the Owner (section 10). */
    kind: z.enum(['recipe']).optional(),
    /**
     * p3 card 4: this request repeats the job of an earlier request the CEO filed (`aom ceo devops --again <id>`). The
     * workstation's remembered yes then runs exactly that approved job, whatever the new wording says.
     */
    again: z.uuid().optional(),
    /**
     * Owner's Card 71: a Card 70 repair Ada asks DevOps to run on the card (`--repair <name>` or `'{"action":...,
     * "params":{...}}'`). DevOps sees it in its prompt and runs it the normal way; her own `repair` is the fallback.
     */
    repair: DevopsRepairFlagSchema.optional(),
  })
  .refine((p) => p.workstation || p.project || p.env, {
    message: 'name a --project, an --env or a --workstation',
  });

/**
 * The workstation a DevOps request goes to (docs/design/ceo-front-door.md section 6.1): the named one, else the workstation
 * of the project's (or the named environment's) remote deploy target, else the Owner's DevOps-equipped workstation.
 */
async function devopsWorkstation(
  db: Queryable,
  env: ActionEnv,
  p: z.infer<typeof DevopsP>,
): Promise<{ ws: Row; project?: Row; target?: Row } | string> {
  const withDevops = `EXISTS (SELECT 1 FROM agents a WHERE a.workstation_id = w.id AND a.org_id=$1 AND a.is_devops AND a.status='active')`;
  if (p.workstation) {
    const ws = await one(
      db,
      `SELECT w.id, w.name FROM workstations w WHERE w.status='active' AND (lower(w.name)=lower($2) OR w.id::text=$2) AND ${withDevops}`,
      [env.orgId, p.workstation],
    );
    return ws ? { ws } : `no workstation named ${p.workstation} with a DevOps engineer of this organization`;
  }
  let project: Row | undefined;
  if (p.project) {
    project = await one(db, `SELECT id, key FROM projects WHERE org_id=$1 AND key=upper($2)`, [
      env.orgId,
      p.project,
    ]);
    if (!project) return `project ${p.project.toUpperCase()} not found`;
  }
  let target: Row | undefined;
  if (p.env || project) {
    const targets = await rows(
      db,
      `SELECT t.id, t.name, t.kind, t.workstation_id, t.project_id FROM deploy_targets t
        WHERE t.org_id=$1 AND t.removed_at IS NULL AND ($2::uuid IS NULL OR t.project_id=$2)
          AND ($3::text IS NULL OR lower(t.name)=lower($3)) ORDER BY t.created_at`,
      [env.orgId, project?.id ?? null, p.env ?? null],
    );
    if (p.env && targets.length === 0)
      return `no environment named ${p.env}${project ? ` in ${project.key}` : ''}`;
    if (p.env && targets.length > 1 && !project)
      return `several projects have an environment named ${p.env}: add --project`;
    target = targets.find((t) => t.workstation_id) ?? (p.env ? targets[0] : undefined);
  }
  if (target?.workstation_id) {
    const ws = await one(
      db,
      `SELECT w.id, w.name FROM workstations w WHERE w.id=$2 AND w.status='active' AND ${withDevops}`,
      [env.orgId, target.workstation_id],
    );
    if (ws) return { ws, ...(project ? { project } : {}), target };
  }
  // The Owner's own DevOps-equipped workstation (a local environment runs where its owner works).
  const ws = await one(
    db,
    `SELECT w.id, w.name FROM workstations w
      WHERE w.status='active' AND w.user_id=$2 AND ${withDevops}
      ORDER BY w.connected DESC, w.last_seen_at DESC NULLS LAST LIMIT 1`,
    [env.orgId, env.owner.id],
  );
  if (!ws) return 'no workstation with a DevOps engineer is available for this';
  return { ws, ...(project ? { project } : {}), ...(target ? { target } : {}) };
}

/** p3 card 4: how long an earlier request may be repeated with `--again` (the runner's remembered yes lasts 24 h too). */
const AGAIN_MAX_AGE_MS = 24 * 3_600_000;

/**
 * p3 card 4 (`--again <id>`): the earlier request X this one repeats, or why it cannot be repeated. X must be a request of
 * this organization that this CEO filed, for the same workstation, card, project and kind, done or failed, and under
 * 24 h old. `reserved` (B1): the job is owner-reserved when X's wording, or that of any request of the same job, is
 * destructive, or when the Owner accepted a reserved recommendation for one of them: a reworded repeat never gets past the
 * `devops_destructive` check. `production`: the wording of one of them names production work (the reason of a refusal).
 */
async function againOf(
  db: Queryable,
  env: ActionEnv,
  p: z.infer<typeof DevopsP>,
  where: { wsId: string; cardId: string | null; projectId: string | null },
): Promise<{ id: string; jobRef: string; summary: string; reserved: boolean; production: boolean } | string> {
  const x = await one(db, `SELECT * FROM devops_requests WHERE id=$1 AND org_id=$2`, [p.again, env.orgId]);
  const name = `request ${String(p.again).slice(0, 8)}`;
  if (!x) return `--again: ${name} is not a DevOps request of this organization`;
  if (x.origin !== 'ceo' || x.requested_by_kind !== 'agent' || x.requested_by_id !== env.agentId)
    return `--again: ${name} was not filed by you (only your own earlier requests can be repeated)`;
  if (x.status !== 'done' && x.status !== 'failed')
    return `--again: ${name} is still ${x.status}; repeat it only once it is done or failed`;
  if (env.now.getTime() - new Date(x.created_at).getTime() > AGAIN_MAX_AGE_MS)
    return `--again: ${name} is older than 24 hours: file it as a new request (the Owner is asked again)`;
  const c = (x.context ?? {}) as { projectId?: string; requestKind?: string };
  if (x.workstation_id !== where.wsId) return `--again: ${name} ran on another workstation`;
  if ((x.card_id ?? null) !== where.cardId) return `--again: ${name} was for another card`;
  if ((c.projectId ?? null) !== where.projectId)
    return `--again: ${name} was for another project or environment`;
  if ((c.requestKind ?? null) !== (p.kind ?? null)) return `--again: ${name} was another kind of request`;
  const jobRef = String(x.job_ref ?? x.id);
  const family = await rows(
    db,
    `SELECT r.id, r.summary,
            EXISTS (SELECT 1 FROM ceo_actions d JOIN ceo_actions rec ON rec.id = d.accepted_from AND rec.org_id = d.org_id
                     WHERE d.org_id = r.org_id AND d.action = 'devops' AND d.result->>'requestId' = r.id::text
                       AND rec.cause = 'reserved') AS accepted_reserved
       FROM devops_requests r WHERE r.org_id=$1 AND (r.id=$2::uuid OR r.job_ref=$2::uuid OR r.id=$3::uuid)`,
    [env.orgId, jobRef, x.id],
  );
  const reserved = family.some((r) => DESTRUCTIVE.test(String(r.summary)) || r.accepted_reserved === true);
  const production = family.some((r) => PRODUCTION_WORK.test(String(r.summary)));
  return { id: String(x.id), jobRef, summary: String(x.summary), reserved, production };
}

const devops: ActionDef<z.infer<typeof DevopsP>> = {
  cls: 'devops.request',
  schema: DevopsP,
  describe: (p, pr) => `Ask DevOps on ${pr.subjectLabel}: "${truncate(p.text, 100)}"`,
  async prepare(env, p) {
    const tx = env.ctx.pool;
    if (p.kind === 'recipe') {
      if (env.originKind !== 'owner')
        return refuse('a delivery recipe is drafted in a conversation with the Owner: ask him in the chat');
      if (!p.project) return refuse('a recipe request names its --project');
    }
    let found = await devopsWorkstation(tx, env, p);
    if (typeof found === 'string') return refuse(found);
    if (p.kind === 'recipe' && found.project) {
      // The recipe is saved into the project vault: a local vault is a folder on one workstation, and DevOps must be there.
      const vault = await projectVault(tx, found.project.id);
      if (!vault) return refuse(NO_PROJECT_VAULT);
      if (vault.storage === 'local' && vault.workstationId !== found.ws.id) {
        const ws = await one(
          tx,
          `SELECT w.id, w.name FROM workstations w WHERE w.id=$2 AND w.status='active'
              AND EXISTS (SELECT 1 FROM agents a WHERE a.workstation_id = w.id AND a.org_id=$1 AND a.is_devops AND a.status='active')`,
          [env.orgId, vault.workstationId],
        );
        if (!ws)
          return refuse('the project vault is a local folder on a workstation that has no DevOps engineer');
        found = { ...found, ws };
      }
    }
    const card = p.card ? await cardOf(tx, env, p.card) : undefined;
    if (p.card && !card) return refuse(`card ${p.card} not found`);
    // One DevOps shift per conflict: while the server's conflict request for the card is open, no second request.
    if (card) {
      const conflict = await one(
        tx,
        `SELECT r.id, (SELECT count(*)::int FROM devops_requests p
                        WHERE p.card_id = r.card_id AND p.origin='conflict' AND p.created_at <= r.created_at) AS attempt
           FROM devops_requests r
          WHERE r.card_id=$1 AND r.origin='conflict' AND r.status IN ('queued','running','needs_approval')
          ORDER BY r.created_at DESC LIMIT 1`,
        [card.id],
      );
      if (conflict)
        return refuse(
          `DevOps is already working on the conflict of ${card.ref} (request ${String(conflict.id).slice(0, 8)}, attempt ${conflict.attempt} of ${MAX_CONFLICT_ATTEMPTS}): follow it; file again after it ends`,
        );
    }
    // Owner's Card 71: a named repair is checked against the Card 70 catalogue and only touches a card's own worktree.
    const named = p.repair ? parseRequestedRepair(p.repair) : undefined;
    if (named && 'error' in named) return refuse(named.error);
    if (named && (!card || p.kind === 'recipe'))
      return refuse('a repair is named only on a request for a card: add --card <REF>');
    // GWP-596: on the platform project Ada is held to the same platform guard as the agents.
    const guard = await platformDevopsGuard(
      tx,
      { projectId: (card?.project_id as string | undefined) ?? (found.project?.id as string | undefined) },
      p.text,
    );
    if (guard) return refuse(guard.message);
    // An environment problem a card asked about waits for the owner's answer on the desk: never filed from here.
    let problem: ReturnType<typeof problemOfText> | undefined;
    if (p.kind !== 'recipe') {
      problem = problemOfText(p.text, String(found.ws.id));
      const gate = problem
        ? await environmentProblemGate(tx, env.orgId, problem.key, env.ctx.clock.now())
        : undefined;
      if (gate) {
        // When the owner handed environment problems to Ada, the open question is hers to answer: that files the request as
        // hers and parks the blocked cards. An earlier answer does not stop her filing it again.
        const adaHas = effectiveSwitch(env.ceo.policy, 'environment_problem') === 'ada';
        if (!adaHas) return refuse(environmentGateRefusal(gate));
        if (gate.state === 'open')
          return refuse(
            `This environment problem has an open question (${gate.deskItemId.slice(0, 8)}): answer it with option env-devops to send it to DevOps; that parks the card and files the request as yours.`,
          );
      }
    }
    const again = p.again
      ? await againOf(tx, env, p, {
          wsId: String(found.ws.id),
          cardId: card ? String(card.id) : null,
          projectId: found.project ? String(found.project.id) : null,
        })
      : undefined;
    if (typeof again === 'string') return refuse(again);
    // A recipe draft changes a scratch folder and the project vault only; running it takes the Owner's approval.
    // p3 card 4 (B1): a repeat is reserved when the new text OR the job it repeats is destructive (the run is that job).
    const reserved = again
      ? DESTRUCTIVE.test(p.text) || again.reserved
      : p.kind !== 'recipe' && DESTRUCTIVE.test(p.text);
    return {
      subjectKind: 'workstation',
      subjectId: found.ws.id as string,
      subjectLabel: found.ws.name as string,
      reservedKey: reserved ? 'devops_destructive' : null,
      // the reason of an owner-only refusal only: reserved work that names production is refused as production work
      devopsProduction: reserved && (PRODUCTION_WORK.test(p.text) || again?.production === true),
      data: {
        ws: found.ws,
        card,
        project: found.project,
        target: found.target,
        again,
        problemKey: problem?.key,
        ...(named ? { repair: named.request } : {}),
      },
    };
  },
  async execute(env, p, pr) {
    const ws = pr.data?.ws as Row;
    const card = pr.data?.card as Row | undefined;
    const project = pr.data?.project as Row | undefined;
    const target = pr.data?.target as Row | undefined;
    const again = pr.data?.again as { id: string; jobRef: string; summary: string } | undefined;
    // 1.10.0 (R18-D): the CEO asks its own organization's engineer only, never another organization's.
    const agent = await devopsAgentOn(env.ctx.pool, ws.id, env.orgId, { strict: true });
    if (!agent) throw conflict('no_devops_agent', 'this workstation has no DevOps engineer');
    const r = await withAppendTx(env.ctx.pool, (tx) =>
      createDevOpsRequestIn(env.ctx, tx, {
        workstationId: ws.id,
        orgId: env.orgId,
        strictOrg: true,
        summary:
          p.kind === 'recipe'
            ? `${recipeRequestPreamble(String(project?.key ?? p.project))}\n\n${p.text}`
            : p.text,
        requestedBy: { kind: 'agent', id: env.agentId, name: env.agentName },
        origin: 'ceo',
        ...(pr.data?.problemKey ? { problemKey: String(pr.data.problemKey) } : {}),
        ...(again ? { repeatOf: again } : {}),
        ...(card ? { cardId: card.id } : {}),
        ...(card && pr.data?.repair ? { repair: pr.data.repair as RepairRequest } : {}),
        ...(project || target
          ? {
              context: {
                ...(project ? { projectId: project.id } : {}),
                workstationId: ws.id,
                ...(p.kind === 'recipe'
                  ? {
                      requestKind: 'recipe' as const,
                      projectKey: String(project?.key ?? p.project).toUpperCase(),
                      ...(env.originKind === 'owner' ? { ownerTurn: true } : {}),
                    }
                  : {}),
              },
            }
          : {}),
      }),
    );
    if (card)
      await env.ctx.store.append(
        cardThreadNote(
          card,
          `${env.agentName} asked DevOps (request ${r.requestId.slice(0, 8)}): ${p.text.replace(/\s+/g, ' ').slice(0, 200)}`,
          { devopsRequestId: r.requestId },
        ),
      );
    env.ctx.services.dispatcher.trigger();
    return {
      message:
        'Request sent to the DevOps engineer. You get its result when it ends. Follow it with `--wait` too if you like.',
      result: { requestId: r.requestId, workstation: ws.name },
    };
  },
};

export const ACTIONS: Partial<Record<CeoActionName, ActionDef>> = {
  answer,
  triage,
  'resolve-notice': resolveNotice,
  release,
  'release-backoff': releaseBackoffAction,
  priority,
  'stop-shift': stopShift,
  'kill-tools': killTools,
  'pause-agent': pauseAgent,
  'resume-agent': resumeAgent,
  devops,
  message,
};

export const classOfAction = (name: string): ActionClass | undefined =>
  (ACTIONS as Record<string, ActionDef>)[name]?.cls;
void notFound;
