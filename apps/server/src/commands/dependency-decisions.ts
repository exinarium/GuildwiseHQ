import { randomUUID } from 'node:crypto';
import {
  CardRebuildPayloadSchema,
  CardRebuildResultSchema,
  DEPENDENCY_CANCEL_CAP,
  DEPENDENCY_CANCELLED_SUBKIND,
  DEPENDENCY_DECISION_OPTIONS,
  DEPENDENCY_KIND_LABEL,
  type DependencyDecisionChoice,
  type DeskActor,
  dependencyKindOf,
  streamId,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import type { Tx } from '../db/tx.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { enqueueRunnerCommand } from '../runner-gateway/commands-queue.ts';
import { cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';
import { restackPayload } from './stack.ts';
import { adaFirstRoute } from './stop-loss.ts';

/**
 * A card that others depend on is cancelled (build ahead, GWP-613): each open dependent card waits for a decision by Ada
 * (or the owner): drop the dependency, rebuild its branch from the working branch without the cancelled card's code,
 * wait for a replacement card, or cancel it too. Nothing is taken by default. The decision lives in
 * `dependency_decisions` (one row per dependent x cancelled card); the dispatcher and every landing path hold the card
 * while it is open (`decisionHoldSql`).
 */

/** A dependent card of the cancelled card and the cancelled card's commit its branch carries (built ahead on it). */
interface Dependent {
  card: Row;
  kind: 'code' | 'order';
  builtOnSha: string | null;
  viaCardId: string | null;
  viaRef: string | null;
  /**
   * No edge to the cancelled card and not built directly on it: only the commit to exclude is recorded (it follows its
   * own base card's decision).
   */
  exclusionOnly: boolean;
}

/**
 * The cancelled card's commit carried by card `b`'s branch: `b` built directly on `a` (its stack base sha), or `a` lies
 * on `b`'s stack chain (the base sha of the card in the chain that was built on `a`; `via` is `b`'s own base card).
 */
async function carriedCommit(
  db: Queryable,
  b: Row,
  aId: string,
): Promise<{ sha: string | null; viaCardId: string | null; viaRef: string | null }> {
  if (b.stack_base_card_id === aId) return { sha: b.stack_base_sha ?? null, viaCardId: null, viaRef: null };
  if (!(b.stack_chain ?? []).includes(aId)) return { sha: null, viaCardId: null, viaRef: null };
  const onA = await one<{ stack_base_sha: string | null }>(
    db,
    `SELECT stack_base_sha FROM cards WHERE id = ANY($1::uuid[]) AND stack_base_card_id = $2 LIMIT 1`,
    [[b.stack_base_card_id, ...(b.stack_chain ?? [])], aId],
  );
  const via = await one<{ ref: string }>(db, 'SELECT ref FROM cards WHERE id=$1', [b.stack_base_card_id]);
  return { sha: onA?.stack_base_sha ?? null, viaCardId: b.stack_base_card_id, viaRef: via?.ref ?? null };
}

/**
 * The open cards affected by cancelling `a`: those that depend on it, and those whose branch carries its commit. A card
 * built directly on `a`'s branch needs a decision even without an edge (the edge was removed after it was stacked, or
 * `a` was split); a card that carries `a`'s commit only through its own base card follows that card's decision.
 */
export async function dependentsOf(
  db: Queryable,
  a: Row,
  alsoCancelling?: ReadonlySet<string>,
): Promise<Dependent[]> {
  const found = await rows(
    db,
    `SELECT b.*, d.kind AS dep_kind, (d.card_id IS NOT NULL) AS has_edge FROM cards b
       LEFT JOIN card_dependencies d ON d.card_id = b.id AND d.depends_on_card_id = $1
      WHERE b.status NOT IN ('done','cancelled') AND b.id <> $1
        AND (d.card_id IS NOT NULL OR b.stack_base_card_id = $1 OR $1 = ANY (b.stack_chain))
      ORDER BY b.number`,
    [a.id],
  );
  const out: Dependent[] = [];
  for (const b of found) {
    if (alsoCancelling?.has(b.id)) continue;
    const carried = await carriedCommit(db, b, a.id);
    if (!b.has_edge && !carried.sha) continue;
    out.push({
      card: b,
      kind: dependencyKindOf(b.dep_kind),
      builtOnSha: carried.sha,
      viaCardId: carried.viaCardId,
      viaRef: carried.viaRef,
      exclusionOnly: !b.has_edge && b.stack_base_card_id !== a.id,
    });
  }
  return out;
}

/** The options of the decision for one dependent card (`drop` only when its branch carries none of the cancelled code). */
export function decisionOptions(
  a: { ref: string },
  carriesCommit: boolean,
): { id: DependencyDecisionChoice; label: string; description: string }[] {
  return [
    ...(carriesCommit
      ? []
      : [
          {
            id: DEPENDENCY_DECISION_OPTIONS.drop,
            label: 'Drop the dependency and go on',
            description: `Remove ${a.ref} from this card's dependencies; the card goes on where it is.`,
          },
        ]),
    {
      id: DEPENDENCY_DECISION_OPTIONS.rebuild,
      label: 'Rebuild from the working branch',
      description: `Remove ${a.ref}; the card's branch is rebuilt on the working branch without ${a.ref}'s code and the card is built, reviewed and tested again.`,
    },
    {
      id: DEPENDENCY_DECISION_OPTIONS.replace,
      label: 'Wait for a replacement card',
      description:
        'Name the replacement card (its ref, for example GWP-12) in the answer: the card waits for it instead.',
    },
    {
      id: DEPENDENCY_DECISION_OPTIONS.cancel,
      label: 'Cancel this card too',
      description: 'Give up on this card as well.',
    },
  ];
}

/**
 * The events to append when card `a` is cancelled, BEFORE its `CardCancelled` (so the held designs and the dispatcher
 * see the open decision with the cancellation): per open dependent card one `DependencyDecisionOpened`, one pinned,
 * non-blocking `dependency_cancelled` question held for Ada, and a note on its thread. None when `a` already landed with
 * code (nothing to decide), or it goes with its project.
 */
export async function dependentsDecisionEvents(
  ctx: Ctx,
  tx: Tx,
  a: Row,
  opts: { cause?: string; alsoCancelling?: ReadonlySet<string> } = {},
): Promise<AppendInput[]> {
  if (a.merged_into_working_at || a.status === 'done' || a.status === 'cancelled') return [];
  if (opts.cause === 'project_archived' || opts.cause === 'project_converted') return [];
  const out: AppendInput[] = [];
  for (const d of await dependentsOf(tx, a, opts.alsoCancelling))
    out.push(...(await decisionEventsFor(ctx, tx, a, d)));
  return out;
}

/**
 * The events of one dependent card `d` of the cancelled card `a`: its `DependencyDecisionOpened`, and unless it is
 * exclusion-only, the pinned `dependency_cancelled` question for Ada and the thread note (else only a note).
 */
async function decisionEventsFor(ctx: Ctx, tx: Tx, a: Row, d: Dependent): Promise<AppendInput[]> {
  const out: AppendInput[] = [];
  const b = d.card;
  const decisionId = randomUUID();
  out.push({
    streamId: streamId.card(b.id),
    event: {
      type: 'DependencyDecisionOpened',
      payload: {
        decisionId,
        cardId: b.id,
        cancelledCardId: a.id,
        kind: d.kind,
        builtOnSha: d.builtOnSha,
        viaCardId: d.viaCardId,
        ...(d.exclusionOnly ? { exclusionOnly: true } : {}),
      },
    },
    actor: SYSTEM_ACTOR,
    scope: projectScope(b.org_id, b.project_id),
  });
  if (d.exclusionOnly) {
    out.push(
      cardMessage(
        b,
        { kind: 'system' },
        'system',
        `${a.ref} (${a.title}) was cancelled. ${b.ref} is built on ${d.viaRef ?? 'a card'} that carries ${a.ref}'s commit ${d.builtOnSha?.slice(0, 12)}: that commit never lands through ${b.ref}.`,
      ),
    );
    return out;
  }
  const { route, ceoHold, note } = await adaFirstRoute(ctx, tx, b);
  const carries = d.builtOnSha
    ? ` ${b.ref}'s branch carries ${a.ref}'s commit ${d.builtOnSha.slice(0, 12)}${d.viaRef ? ` (through ${d.viaRef})` : ''}; it never lands.`
    : '';
  out.push(
    {
      streamId: streamId.desk(decisionId),
      event: {
        type: 'QuestionRaised',
        payload: {
          deskItemId: decisionId,
          cardId: b.id,
          projectId: b.project_id,
          askedBy: { kind: 'system' },
          doing: `${a.ref} (${a.title}) was cancelled`,
          question: `${b.ref} (${b.title}) depends on ${a.ref} (${DEPENDENCY_KIND_LABEL[d.kind]}), which was cancelled.${carries} How does ${b.ref} go on?`,
          options: decisionOptions({ ref: String(a.ref) }, !!d.builtOnSha),
          blocking: false,
          routedTo: route.routedTo,
          ...(route.routedAgentId ? { routedAgentId: route.routedAgentId } : {}),
          chainLevel: route.level,
          ...(ceoHold ? { triage: ceoHold } : {}),
          topic: 'order',
          subkind: DEPENDENCY_CANCELLED_SUBKIND,
          dedupLedgerIds: [],
          affectedCardIds: [b.id, a.id],
          pinned: true,
          data: {
            cancelledCardId: a.id,
            cancelledRef: a.ref,
            cancelledTitle: a.title,
            kind: d.kind,
            builtOnSha: d.builtOnSha,
            viaRef: d.viaRef,
          },
        },
      },
      actor: SYSTEM_ACTOR,
      scope: projectScope(b.org_id, b.project_id),
    },
    cardMessage(
      b,
      { kind: 'system' },
      'system',
      `${a.ref} (${a.title}), which ${b.ref} depends on, was cancelled.${carries} ${b.ref} waits for a decision: drop the dependency, rebuild from the working branch, wait for a replacement or cancel. ${
        b.claim_id ? 'The running shift finishes; the next stage waits. ' : ''
      }${note}`,
      { deskItemId: decisionId },
    ),
  );
  return out;
}

/** The stacked cards whose base card was cancelled and that have no open or taken decision on it. */
const stackCancelledSql = (c: string): string => `
  ${c}.status NOT IN ('done','cancelled') AND sb.status = 'cancelled' AND sb.merged_into_working_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM dependency_decisions x WHERE x.card_id = ${c}.id AND x.cancelled_card_id = sb.id
                    AND x.state IN ('open','decided'))`;

/**
 * A stacked card whose base card is cancelled and that has no open or taken decision on it (the base was cancelled
 * before decisions existed, or by a path that opened none): opens the decision now, exactly as a cancel does, so the
 * card shows why it waits and Ada is woken once. Idempotent: the decision row is the record; each card is re-read under
 * a row lock. A paused project waits until it is resumed (its wakes are held). Never moves, merges or restacks anything:
 * the card stays held. Run by the dispatcher after the stack pass. Returns how many decisions it opened.
 */
export async function stackCancelledPass(ctx: Ctx): Promise<number> {
  const due = await rows<{ id: string }>(
    ctx.pool,
    `SELECT c.id FROM cards c
       JOIN cards sb ON sb.id = c.stack_base_card_id
       JOIN projects p ON p.id = c.project_id AND p.status = 'active' AND p.paused_at IS NULL
      WHERE ${stackCancelledSql('c')}
      ORDER BY c.number LIMIT 20`,
  );
  let opened = 0;
  for (const { id } of due) {
    const done = await withAppendTx(ctx.pool, async (tx) => {
      const b = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE SKIP LOCKED', [id]);
      if (!b?.stack_base_card_id) return false;
      const still = await one(
        tx,
        `SELECT sb.* FROM cards c JOIN cards sb ON sb.id = c.stack_base_card_id
           JOIN projects p ON p.id = c.project_id AND p.status = 'active' AND p.paused_at IS NULL
          WHERE c.id = $1 AND ${stackCancelledSql('c')}`,
        [id],
      );
      if (!still) return false;
      const d = (await dependentsOf(tx, still)).find((x) => x.card.id === id);
      if (!d) return false;
      const events = await decisionEventsFor(ctx, tx, still, d);
      if (!events.length) return false;
      await ctx.store.append(events, { tx });
      return true;
    });
    if (done) opened++;
  }
  return opened;
}

/** Who answered a `dependency_cancelled` question. */
export interface DecisionAnswerer {
  user: { id: string; displayName: string };
  actor: AppendInput['actor'];
  author: Parameters<typeof cardMessage>[1];
  by: DeskActor;
}

/** The replacement card named in an answer ("GWP-12"), checked: same project, open, not the card nor the cancelled one, no cycle. */
export async function replacementOf(
  db: Queryable,
  b: Row,
  cancelledCardId: string,
  answer: string,
): Promise<{ card: Row } | { refuse: string }> {
  const ref = answer.match(/\b([A-Z][A-Z0-9]*-\d+)\b/i)?.[1]?.toUpperCase();
  if (!ref) return { refuse: 'name the replacement card by its ref (for example GWP-12) in the answer' };
  const r = await one(db, 'SELECT * FROM cards WHERE project_id=$1 AND ref=$2', [b.project_id, ref]);
  if (!r) return { refuse: `${ref} is not a card of this project` };
  if (r.id === b.id || r.id === cancelledCardId)
    return { refuse: `${ref} cannot replace itself or ${b.ref}` };
  if (r.status === 'cancelled') return { refuse: `${ref} is cancelled` };
  const cycle = await one(
    db,
    `WITH RECURSIVE walk(id) AS (
       SELECT depends_on_card_id FROM card_dependencies WHERE card_id = $1
       UNION SELECT d.depends_on_card_id FROM card_dependencies d JOIN walk w ON d.card_id = w.id)
     SELECT 1 FROM walk WHERE id = $2 LIMIT 1`,
    [r.id, b.id],
  );
  if (cycle) return { refuse: `${ref} depends on ${b.ref} itself: waiting for it would never end` };
  return { card: r };
}

/**
 * Why Ada may not take this option herself (it then goes to the owner as her recommendation), or null. `drop` and
 * `replace` change the order between cards (`card.order`); `rebuild` moves the card back to Build (`card.move`);
 * `cancel` cancels it (`card.cancel`), and at most DEPENDENCY_CANCEL_CAP dependents of one cancelled card unless the
 * owner delegated mass cancels. A decision reopened after a failed rebuild is the owner's.
 */
export async function adaDecisionRefusal(
  db: Queryable,
  policy: { classes: Record<string, { mode?: string } | undefined>; delegated?: readonly string[] },
  item: Row,
  optionId: string | undefined,
  answer: string,
): Promise<string | null> {
  if (item.subkind !== DEPENDENCY_CANCELLED_SUBKIND) return null;
  const mode = (cls: string) => policy.classes[cls]?.mode ?? 'recommend';
  const data = (item.data ?? {}) as { cancelledCardId?: string };
  if (!optionId) return 'choose one of the options (drop, rebuild, replace or cancel)';
  const decision = await one<{ rebuild_state: string | null }>(
    db,
    'SELECT rebuild_state FROM dependency_decisions WHERE id=$1',
    [item.id],
  );
  if (decision?.rebuild_state === 'failed')
    return "the rebuild of this card's branch already failed once, so the owner decides this time. Recommend an option to the owner instead.";
  if (optionId === DEPENDENCY_DECISION_OPTIONS.cancel) {
    if (mode('card.cancel') !== 'decide')
      return `option 'cancel' cancels the card, and the owner's policy does not let you decide card cancellations (card.cancel is ${mode('card.cancel')}). Recommend it to the owner instead, or choose another option.`;
    if (!(policy.delegated ?? []).includes('mass_cancel')) {
      const done = await one<{ n: number }>(
        db,
        `SELECT count(*)::int AS n FROM dependency_decisions
          WHERE cancelled_card_id = $1 AND choice = 'cancel' AND decided_by->>'kind' = 'agent'`,
        [data.cancelledCardId],
      );
      if ((done?.n ?? 0) >= DEPENDENCY_CANCEL_CAP)
        return `you cancelled ${done?.n} cards that depended on the same cancelled card already: cancelling more is a mass cancel, which the owner keeps. Recommend it to the owner instead.`;
    }
  }
  if (
    (optionId === DEPENDENCY_DECISION_OPTIONS.drop || optionId === DEPENDENCY_DECISION_OPTIONS.replace) &&
    mode('card.order') !== 'decide'
  )
    return `option '${optionId}' changes the order between cards, and the owner's policy does not let you decide that (card.order is ${mode('card.order')}). Recommend it to the owner instead, or choose another option.`;
  if (optionId === DEPENDENCY_DECISION_OPTIONS.rebuild && mode('card.move') !== 'decide')
    return `option 'rebuild' sends the card back to Build, and the owner's policy does not let you decide card moves (card.move is ${mode('card.move')}). Recommend it to the owner instead.`;
  if (optionId === DEPENDENCY_DECISION_OPTIONS.replace) {
    const b = item.card_id ? await one(db, 'SELECT * FROM cards WHERE id=$1', [item.card_id]) : undefined;
    if (b) {
      const r = await replacementOf(db, b, data.cancelledCardId ?? '', answer);
      if ('refuse' in r) return r.refuse;
    }
  }
  return null;
}

/** The dependencies of `b` after removing `aId` (and adding `add`), as `CardUpdated.changes.dependencies`. */
async function nextDependencies(tx: Tx, b: Row, aId: string, add?: string): Promise<string[]> {
  const cur = await rows<{ id: string }>(
    tx,
    'SELECT depends_on_card_id AS id FROM card_dependencies WHERE card_id=$1',
    [b.id],
  );
  const next = cur.map((r) => r.id).filter((id) => id !== aId);
  if (add && !next.includes(add)) next.push(add);
  return next;
}

/**
 * The answer of a `dependency_cancelled` question performs its option, in the answer's transaction (owner: desk.ts;
 * Ada: ceo/actions.ts). The decision is recorded on the card (`DependencyDecisionTaken`) with a note on its thread.
 * `onRebuild` asks the runner to rebuild the branch (only for a card built directly on the cancelled card's branch).
 */
export async function dependencyCancelledAnswered(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  optionId: string | undefined,
  answer: string,
  by: DecisionAnswerer,
  deps: {
    cancel: (b: Row, reason: string) => Promise<void>;
    rebuild?: (b: Row, decision: Row) => Promise<boolean>;
  },
): Promise<void> {
  if (item.subkind !== DEPENDENCY_CANCELLED_SUBKIND || !item.card_id) return;
  const decision = await one(tx, 'SELECT * FROM dependency_decisions WHERE id=$1 FOR UPDATE', [item.id]);
  if (!decision || decision.state !== 'open') return;
  const b = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [item.card_id]);
  const a = await one(tx, 'SELECT * FROM cards WHERE id=$1', [decision.cancelled_card_id]);
  if (!b || !a) return;
  const scope = projectScope(b.org_id, b.project_id);
  if (['done', 'cancelled'].includes(b.status)) {
    await ctx.store.append(
      [
        {
          streamId: streamId.card(b.id),
          event: {
            type: 'DependencyDecisionSuperseded',
            payload: { decisionId: decision.id, cardId: b.id, reason: 'card_closed' },
          },
          actor: by.actor,
          scope,
        },
        cardMessage(
          b,
          by.author,
          'comment',
          `The decision on cancelled ${a.ref} was not carried out: ${b.ref} is ${b.status}.`,
        ),
      ],
      { tx },
    );
    return;
  }
  // An answer that cannot be carried out is refused (the transaction rolls back and the question stays open): the card
  // must never be left without a decision.
  const choice = (optionId ?? '') as DependencyDecisionChoice;
  if (!Object.values(DEPENDENCY_DECISION_OPTIONS).includes(choice))
    throw conflict('option_required', 'choose one of the options: drop, rebuild, replace or cancel');
  if (choice === 'drop' && decision.built_on_sha)
    throw conflict(
      'option_not_offered',
      `${b.ref}'s branch carries ${a.ref}'s code: rebuild, replace or cancel`,
    );
  let replacement: Row | undefined;
  if (choice === 'replace') {
    const r = await replacementOf(tx, b, a.id, answer);
    if ('refuse' in r) throw conflict('invalid_replacement', r.refuse);
    replacement = r.card;
  }
  const taken: AppendInput = {
    streamId: streamId.card(b.id),
    event: {
      type: 'DependencyDecisionTaken',
      payload: {
        decisionId: decision.id,
        cardId: b.id,
        cancelledCardId: a.id,
        choice,
        ...(replacement ? { replacementCardId: replacement.id } : {}),
        by: by.by,
      },
    },
    actor: by.actor,
    scope,
  };
  if (choice === 'cancel') {
    await ctx.store.append([taken], { tx });
    await deps.cancel(b, `cancelled with ${a.ref}: ${answer}`);
    return;
  }
  const events: AppendInput[] = [taken];
  const hasEdge = !!(await one(
    tx,
    'SELECT 1 FROM card_dependencies WHERE card_id=$1 AND depends_on_card_id=$2',
    [b.id, a.id],
  ));
  if (hasEdge || replacement)
    events.push({
      streamId: streamId.card(b.id),
      event: {
        type: 'CardUpdated',
        payload: {
          cardId: b.id,
          changes: {
            dependencies: await nextDependencies(tx, b, a.id, replacement?.id),
            ...(replacement
              ? { dependencyKinds: { [replacement.id]: dependencyKindOf(decision.dep_kind) } }
              : {}),
          },
        },
      },
      actor: by.actor,
      scope,
    });
  // Built directly on the cancelled card's branch: the branch is rebuilt without its commit before the card goes on.
  const direct = !!decision.built_on_sha && !decision.via_card_id && b.stack_base_card_id === a.id;
  let text: string;
  if (choice === 'drop')
    text = `${a.ref} was removed from ${b.ref}'s dependencies; ${b.ref} goes on where it is.`;
  else if (choice === 'replace')
    text = `${b.ref} now waits for ${replacement?.ref} instead of cancelled ${a.ref}.`;
  else
    text = `${a.ref} was removed from ${b.ref}'s dependencies; ${b.ref} is rebuilt from the working branch without ${a.ref}'s code.`;
  if (direct && choice !== 'drop')
    text += ` Its branch is rebuilt on the working branch without ${a.ref}'s commit ${String(decision.built_on_sha).slice(0, 12)} first; then it goes back to Build and through review and test again.`;
  else if (decision.built_on_sha)
    text += ` ${a.ref}'s commit ${String(decision.built_on_sha).slice(0, 12)} reaches it through ${b.ref}'s base card; it never lands through ${b.ref} (the merge refuses it until the base card is rebuilt).`;
  events.push(
    cardMessage(b, by.author, 'comment', `Decision on cancelled ${a.ref}: ${text}`, { deskItemId: item.id }),
  );
  await ctx.store.append(events, { tx });
  if (direct && choice !== 'drop' && deps.rebuild && !(await deps.rebuild(b, decision)))
    await ctx.store.append(
      await reopenDecisionEvents(
        tx,
        b,
        decision.id,
        'rebuild_not_possible',
        'no rebuild could be asked for (the card has no home workstation, repository or branch)',
      ),
      { tx },
    );
}

/**
 * A taken decision that could not be carried out (the branch rebuild failed, or could not be asked for): the decision is
 * open again, so the card stays held and shows that it waits for a decision, and its desk question is reopened for the
 * owner (out of Ada's hold) to rebuild again, wait for a replacement or cancel.
 */
export async function reopenDecisionEvents(
  db: Queryable,
  b: Row,
  decisionId: string,
  reason: 'rebuild_failed' | 'rebuild_not_possible',
  why: string,
): Promise<AppendInput[]> {
  const item = await one(db, 'SELECT * FROM desk_items WHERE id=$1', [decisionId]);
  const a = await one<{ ref: string }>(
    db,
    'SELECT a.ref FROM dependency_decisions x JOIN cards a ON a.id = x.cancelled_card_id WHERE x.id=$1',
    [decisionId],
  );
  const scope = projectScope(b.org_id, b.project_id);
  const what = reason === 'rebuild_failed' ? 'Rebuilding' : 'Asking for a rebuild of';
  const note =
    `${what} ${b.ref}'s branch without ${a?.ref ?? 'the cancelled card'}'s commit failed: ${why}`.slice(
      0,
      900,
    );
  const out: AppendInput[] = [
    {
      streamId: streamId.card(b.id),
      event: {
        type: 'DependencyDecisionReopened',
        payload: { decisionId, cardId: b.id, reason, error: why.slice(0, 2000) },
      },
      actor: SYSTEM_ACTOR,
      scope,
    },
  ];
  if (item) {
    if (item.status !== 'open')
      out.push({
        streamId: streamId.desk(item.id),
        event: {
          type: 'QuestionReopened',
          payload: { deskItemId: item.id, by: { kind: 'system' }, note, blockedCardIds: [] },
        },
        actor: SYSTEM_ACTOR,
        scope,
      });
    if (item.triage === 'pending')
      out.push({
        streamId: streamId.desk(item.id),
        event: {
          type: 'DeskItemTriaged',
          payload: { deskItemId: item.id, outcome: 'released', note, by: { kind: 'system' } },
        },
        actor: SYSTEM_ACTOR,
        scope,
      });
  }
  out.push(
    cardMessage(
      b,
      { kind: 'system' },
      'system',
      `${note}. ${b.ref} stays held and does not land; the decision is open again on the owner's desk: rebuild again, wait for a replacement or cancel.`,
      { deskItemId: decisionId },
    ),
  );
  return out;
}

/**
 * The open decisions that no longer need taking, closed with their desk question and a note on the card thread:
 * `reopened`: the cancelled card was reopened (every dependent card waits for it again as before);
 * `edited`: the dependent card's dependencies no longer name the cancelled card (`keep`: the ones it still names). A
 * card whose branch carries the cancelled card's commit keeps its decision on an edit: its branch still has to be rebuilt.
 */
export async function supersedeDecisionEvents(
  db: Queryable,
  which: { cancelledCardId: string } | { cardId: string; keep: readonly string[] },
  reason: 'reopened' | 'edited',
  actor: AppendInput['actor'],
  by: DeskActor,
): Promise<AppendInput[]> {
  const open =
    'cancelledCardId' in which
      ? await rows(
          db,
          `SELECT x.*, a.ref AS a_ref FROM dependency_decisions x JOIN cards a ON a.id = x.cancelled_card_id
            WHERE x.cancelled_card_id = $1 AND x.state = 'open'`,
          [which.cancelledCardId],
        )
      : await rows(
          db,
          `SELECT x.*, a.ref AS a_ref FROM dependency_decisions x JOIN cards a ON a.id = x.cancelled_card_id
            WHERE x.card_id = $1 AND x.state = 'open' AND x.built_on_sha IS NULL
              AND NOT (x.cancelled_card_id = ANY ($2::uuid[]))`,
          [which.cardId, which.keep],
        );
  const out: AppendInput[] = [];
  for (const x of open) {
    const b = await one(db, 'SELECT * FROM cards WHERE id=$1', [x.card_id]);
    if (!b) continue;
    const scope = projectScope(b.org_id, b.project_id);
    const why =
      reason === 'reopened'
        ? `${x.a_ref} was reopened: ${b.ref} waits for it as before`
        : `${x.a_ref} was removed from ${b.ref}'s dependencies`;
    out.push(
      {
        streamId: streamId.card(b.id),
        event: { type: 'DependencyDecisionSuperseded', payload: { decisionId: x.id, cardId: b.id, reason } },
        actor,
        scope,
      },
      {
        streamId: streamId.desk(x.id),
        event: {
          type: 'DeskItemResolved',
          payload: { deskItemId: x.id, resolution: 'dismissed', note: `No decision needed: ${why}.`, by },
        },
        actor,
        scope,
      },
      cardMessage(
        b,
        { kind: 'system' },
        'system',
        `The decision on cancelled ${x.a_ref} is no longer needed: ${why}.`,
      ),
    );
  }
  return out;
}

/**
 * The commits that may never land through card `cardId` (a cancelled card's commit its branch carried). Only while that
 * card is still cancelled: once it is reopened it may land again, and then its commit legitimately reaches this card.
 */
export async function excludedCommits(
  db: Queryable,
  cardId: string,
): Promise<{ sha: string; ref: string }[]> {
  return rows<{ sha: string; ref: string }>(
    db,
    `SELECT DISTINCT x.built_on_sha AS sha, a.ref FROM dependency_decisions x JOIN cards a ON a.id = x.cancelled_card_id
      WHERE x.card_id = $1 AND x.built_on_sha IS NOT NULL AND a.status = 'cancelled'`,
    [cardId],
  );
}

/**
 * Asks the card's home runner to rebuild its branch on the working branch without the cancelled card's commit
 * (`card.rebuild`): only the card's own commits after that commit are replayed; on a conflict the branch starts again from
 * the working branch (the old head is kept under a local backup ref). The card stays held (`rebuild_state='pending'`)
 * until the runner answers. False when there is nothing to ask (no worktree, no home).
 */
export async function requestBranchRebuild(
  ctx: Ctx,
  tx: Tx,
  b: Row,
  decision: Row,
  actor: AppendInput['actor'],
): Promise<boolean> {
  if (!b.home_workstation_id || !b.repo_id || !b.branch_name || !decision.built_on_sha) return false;
  const base = await one(tx, 'SELECT * FROM cards WHERE id=$1', [decision.cancelled_card_id]);
  if (!base) return false;
  let payload: Record<string, unknown>;
  try {
    payload = {
      ...(await restackPayload(tx, b, base, 'working')),
      from: decision.built_on_sha,
      onto: { kind: 'working' },
      decisionId: decision.id,
      withoutSha: decision.built_on_sha,
    };
  } catch (err) {
    ctx.log.warn({ cardId: b.id, err }, 'dependency decision: no rebuild could be asked for');
    return false;
  }
  await ctx.store.append(
    [
      {
        streamId: streamId.card(b.id),
        event: {
          type: 'CardBranchRebuildRequested',
          payload: {
            cardId: b.id,
            decisionId: decision.id,
            withoutSha: decision.built_on_sha,
            onto: 'working',
          },
        },
        actor,
        scope: projectScope(b.org_id, b.project_id),
      },
    ],
    { tx },
  );
  await enqueueRunnerCommand(tx, b.home_workstation_id, 'card.rebuild', payload as never);
  return true;
}

/**
 * A rebuild the runner has not answered within this time is asked again (an offline runner, a lost answer). A busy
 * answer is recorded and follows its own rule (rebuildRetryPass).
 */
export const REBUILD_TIMEOUT_MS = 30 * 60_000;

/**
 * A busy answer that came while no shift of the card was running (the runner still freeing the worktree) is asked again
 * after this time rather than on every pass.
 */
export const REBUILD_BUSY_RETRY_MS = 5 * 60_000;

// When a pending rebuild is due to be asked again ($1 = now - REBUILD_TIMEOUT_MS, $2 = now - REBUILD_BUSY_RETRY_MS;
// x = dependency_decisions). The same rule is used by the scan and by the re-check under the row lock.
const REBUILD_DUE_SQL = `x.rebuild_state = 'pending' AND (
    (x.rebuild_busy_at IS NULL AND x.rebuild_requested_at < $1)
    OR (x.rebuild_busy_at IS NOT NULL AND (
          x.rebuild_busy_at < $2
          OR EXISTS (SELECT 1 FROM shifts s WHERE s.card_id = x.card_id AND s.ended_at >= x.rebuild_busy_at))))`;

/**
 * Pending rebuilds of an unclaimed card are asked again in three cases: (a) the runner answered busy and a shift of the
 * card has ended since: at once; (b) it answered busy while no shift was running: after REBUILD_BUSY_RETRY_MS; (c) it
 * has not answered: after REBUILD_TIMEOUT_MS. A claimed card is never asked (the card stays held meanwhile). Run by the
 * dispatcher next to the build-ahead stack pass. Returns how many were asked again.
 */
export async function rebuildRetryPass(ctx: Ctx): Promise<number> {
  const now = ctx.clock.now().getTime();
  const stale = new Date(now - REBUILD_TIMEOUT_MS);
  const busyStale = new Date(now - REBUILD_BUSY_RETRY_MS);
  const due = await rows<{ id: string }>(
    ctx.pool,
    `SELECT x.id FROM dependency_decisions x JOIN cards b ON b.id = x.card_id
      WHERE ${REBUILD_DUE_SQL}
        AND b.status NOT IN ('done','cancelled') AND b.claim_id IS NULL
      ORDER BY x.rebuild_requested_at LIMIT 20`,
    [stale, busyStale],
  );
  let asked = 0;
  for (const { id } of due) {
    const again = await withAppendTx(ctx.pool, async (tx) => {
      const decision = await one(
        tx,
        `SELECT x.* FROM dependency_decisions x WHERE x.id=$3 AND ${REBUILD_DUE_SQL} FOR UPDATE OF x SKIP LOCKED`,
        [stale, busyStale, id],
      );
      if (!decision) return false;
      const b = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [decision.card_id]);
      // a claim taken between the scan and the lock waits for the next pass
      if (!b || b.claim_id) return false;
      return requestBranchRebuild(ctx, tx, b, decision, SYSTEM_ACTOR);
    });
    if (again) asked++;
  }
  return asked;
}

/**
 * `command.result` of `card.rebuild`. `rebased`/`reset`: `CardBranchRebuilt`, then GWP-612's `CardRestacked` onto the
 * working branch (no longer stacked, back to Build for its checks, review and test). A reset lists the card's own commits
 * to redo. Busy (a shift works in the card's worktree): recorded (`CardBranchRebuildBusy`); the request stays pending
 * and rebuildRetryPass asks again once that shift has ended. An error:
 * `failed`; the card stays held and the item is reopened for the owner. An answer for an older request (the card's base
 * sha moved since) is ignored.
 */
export async function applyRebuildResult(
  ctx: Ctx,
  rawPayload: unknown,
  ok: boolean,
  rawResult: unknown,
  error?: string,
): Promise<void> {
  const parsed = CardRebuildPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) return;
  const p = parsed.data;
  const result = CardRebuildResultSchema.safeParse(rawResult);
  await withAppendTx(ctx.pool, async (tx) => {
    const card = await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [p.cardId]);
    const decision = await one(tx, 'SELECT * FROM dependency_decisions WHERE id=$1 FOR UPDATE', [
      p.decisionId,
    ]);
    if (!card || decision?.rebuild_state !== 'pending') return;
    if (card.stack_base_sha && card.stack_base_sha !== p.withoutSha) return;
    const scope = projectScope(card.org_id, card.project_id);
    const r = result.success ? result.data : null;
    if (r && !r.ok && 'busy' in r) {
      // a shift works in the card's worktree: the request stays pending, and the busy answer is recorded so that
      // rebuildRetryPass asks again as soon as that shift has ended (not on every delivery while it runs)
      await ctx.store.append(
        [
          {
            streamId: streamId.card(card.id),
            event: { type: 'CardBranchRebuildBusy', payload: { cardId: card.id, decisionId: p.decisionId } },
            actor: SYSTEM_ACTOR,
            scope,
          },
        ],
        { tx },
      );
      return;
    }
    if (!ok || !r || !r.ok) {
      const why = (r && !r.ok && 'error' in r ? r.error : error) ?? 'no answer';
      await ctx.store.append(
        [
          {
            streamId: streamId.card(card.id),
            event: {
              type: 'CardBranchRebuilt',
              payload: {
                cardId: card.id,
                decisionId: p.decisionId,
                outcome: 'failed',
                kept: [],
                error: why.slice(0, 2000),
              },
            },
            actor: SYSTEM_ACTOR,
            scope,
          },
          ...(await reopenDecisionEvents(tx, card, p.decisionId, 'rebuild_failed', why)),
        ],
        { tx },
      );
      return;
    }
    const kept = r.outcome === 'reset' ? r.kept : [];
    await ctx.store.append(
      [
        {
          streamId: streamId.card(card.id),
          event: {
            type: 'CardBranchRebuilt',
            payload: { cardId: card.id, decisionId: p.decisionId, outcome: r.outcome, head: r.headTo, kept },
          },
          actor: SYSTEM_ACTOR,
          scope,
        },
        ...(card.stack_base_card_id
          ? [
              {
                streamId: streamId.card(card.id),
                event: {
                  type: 'CardRestacked' as const,
                  payload: {
                    cardId: card.id,
                    baseCardId: card.stack_base_card_id,
                    from: p.withoutSha,
                    onto: { working: r.headTo },
                    headFrom: r.headFrom,
                    headTo: r.headTo,
                    treeSame: false,
                    recheck: true,
                    fromStage: card.stage,
                    requestedAt: new Date(decision.rebuild_requested_at ?? ctx.clock.now()).toISOString(),
                  },
                },
                actor: SYSTEM_ACTOR,
                scope,
              },
            ]
          : []),
        cardMessage(
          card,
          { kind: 'system' },
          'system',
          r.outcome === 'reset'
            ? `${card.ref}'s own commits conflicted with the working branch, so its branch starts again from the working branch without the cancelled card's code (the old head is kept under a local backup ref). Redo these commits: ${kept.join('; ') || 'none'}. The cancelled card was cancelled; its code is gone from this branch; make the card work without it.`
            : `${card.ref}'s branch was rebuilt on the working branch without the cancelled card's commit. The cancelled card's code is gone from this branch; make the card work without it. It goes back to Build, then review and test again.`,
        ),
      ],
      { tx },
    );
  });
  ctx.services.dispatcher.trigger();
}
