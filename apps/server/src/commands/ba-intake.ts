import { stripTitlePrefix } from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { badRequest, conflict } from '../errors.ts';
import { loadManageable, type OutsideMark } from './cards.ts';
import { SYSTEM_ACTOR, userActor } from './common.ts';
import {
  cardMissing,
  hasActiveBa,
  missingText,
  queueSpecCardTask,
  scopingAgentRole,
  splitMissing,
} from './spec-card.ts';

/**
 * What became of a draft that `specify:true` could not specify: the BA completes it when it can (a `spec_card` task), and
 * the caller is told plainly when it cannot (no BA means "hire one"; a missing completion action needs a person). A missing
 * repository in a project with several is the BA's too: it finds the repository (or splits the card) through the code graph,
 * and an architect does it when there is no BA or the graph cannot serve. Nobody is ever asked to pick a repository.
 */
export async function completeDraft(
  ctx: Ctx,
  tx: Tx,
  orgId: string,
  owner: AuthSession['user'],
  cardId: string,
  missing: string[],
  opts: { actor?: Parameters<typeof queueSpecCardTask>[3] } = {},
): Promise<{ queued: boolean; text: string; existing?: boolean }> {
  const actor = opts.actor ?? userActor(owner.id);
  const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [cardId])) as Row;
  return queueCompletion(ctx, tx, orgId, card, missing, actor);
}

type Actor = Parameters<typeof queueSpecCardTask>[3];

/** `completeDraft` for any actor: the body that decides whether a task is queued and says what became of the card. */
async function queueCompletion(
  ctx: Ctx,
  tx: Tx,
  orgId: string,
  card: Row,
  missing: string[],
  actor: Actor,
): Promise<{ queued: boolean; text: string; existing?: boolean; taskId?: string }> {
  const { other, scoping } = await splitMissing(tx, card, missing);
  if (other.length)
    return {
      queued: false,
      text: `it stays a draft: it needs ${missingText(other)}, which only a person can add (the BA cannot)`,
    };
  if (scoping) {
    const by = await scopingAgentRole(ctx, tx, card);
    if (!by)
      return {
        queued: false,
        text: `it stays a draft: it has no repository, the project has several, and there is no BA or architect to find it. Recommend hiring a BA`,
      };
    const q = await queueSpecCardTask(ctx, tx, card, actor);
    return {
      queued: true,
      existing: q.existing,
      taskId: q.taskId,
      text: `sent to the ${by === 'ba' ? 'BA' : 'architect'} to find the repository and complete: ${missingText(missing)}`,
    };
  }
  if (!(await hasActiveBa(tx, orgId)))
    return {
      queued: false,
      text: `it stays a draft: missing ${missingText(missing)} and there is no BA to write it. Recommend hiring a BA`,
    };
  const q = await queueSpecCardTask(ctx, tx, card, actor);
  return {
    queued: true,
    existing: q.existing,
    taskId: q.taskId,
    text: `sent to the BA to complete: ${missingText(missing)}`,
  };
}

/**
 * A draft made by an incoming webhook call: the BA completes what it lacks (a repository in a project with several
 * included) or, when nothing is missing, reviews it. Never throws for "no BA": the card stays a draft and the text says so.
 * The card row must exist in `tx` (its events appended).
 */
export async function sendWebhookDraftToBa(
  ctx: Ctx,
  tx: Tx,
  cardId: string,
): Promise<{ queued: boolean; text: string; taskId?: string }> {
  const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1', [cardId])) as Row;
  const missing = await cardMissing(tx, card);
  if (missing.length) return queueCompletion(ctx, tx, card.org_id, card, missing, SYSTEM_ACTOR);
  if (!(await hasActiveBa(tx, card.org_id)))
    return { queued: false, text: 'it stays a draft: there is no BA to review it. Recommend hiring a BA' };
  const q = await queueSpecCardTask(ctx, tx, card, SYSTEM_ACTOR);
  return { queued: true, taskId: q.taskId, text: 'sent to the BA to review' };
}

/**
 * Whether "Send to BA" would queue something for this card: the single rule behind the button (card detail) and the
 * route. A draft that lacks something, all of it the BA can write or find, with an agent to take it and no task open yet.
 */
export async function canSendCardToBa(ctx: Ctx, db: Queryable, card: Row): Promise<boolean> {
  if (card.status !== 'draft') return false;
  const missing = await cardMissing(db, card);
  if (missing.length === 0) return false;
  const { other, scoping } = await splitMissing(db, card, missing);
  if (other.length) return false;
  if (
    await one(
      db,
      `SELECT 1 AS x FROM ba_tasks WHERE card_id=$1 AND kind='spec_card' AND status IN ('queued','running') LIMIT 1`,
      [card.id],
    )
  )
    return false;
  return scoping ? !!(await scopingAgentRole(ctx, db, card)) : await hasActiveBa(db, card.org_id);
}

/**
 * The CEO's intake and Send to BA: a draft card with the given context, which the BA completes and specifies (a
 * `spec_card` task). The card ref exists when this returns, inside the caller's transaction.
 */
export async function baIntakeIn(
  ctx: Ctx,
  tx: Tx,
  orgId: string,
  owner: AuthSession['user'],
  req: {
    projectId: string;
    title: string;
    text: string;
    cardType?: string;
    priority?: number;
    ticket?: string;
    investigation?: boolean;
    /** The text came from outside (a public API key): the card's context (and title) are marked untrusted. */
    outside?: OutsideMark;
  },
): Promise<{
  cardId: string;
  ref: string | undefined;
  next: { queued: boolean; text: string } | undefined;
}> {
  // The title is often the first line of the manager's text: a leading "TITLE:" is a label, not part of it.
  const title = stripTitlePrefix(req.title);
  if (!title) throw badRequest('invalid_title', 'the title is empty');
  const { createCardIn } = await import('./cards.ts');
  const r = await createCardIn(
    ctx,
    tx,
    owner,
    {
      projectId: req.projectId,
      title,
      cardType: req.cardType ?? 'feature',
      fields: { context: req.text, ...(req.ticket ? { externalRef: req.ticket } : {}) },
      specify: true,
      ...(req.priority ? { priority: req.priority } : {}),
      ...(req.investigation ? { investigationOnly: true } : {}),
    } as never,
    req.outside ? { outside: req.outside } : {},
  );
  const next = r.missing?.length
    ? await completeDraft(ctx, tx, orgId, owner, r.cardId, r.missing)
    : undefined;
  const card = await one(tx, 'SELECT ref FROM cards WHERE id=$1', [r.cardId]);
  return { cardId: r.cardId, ref: card?.ref as string | undefined, next };
}

/**
 * "Send to BA" on a draft card page: the BA completes what the card lacks, a missing repository in a project with several
 * included (it finds the repository or splits the card). The text says what became of it.
 */
export async function sendCardToBa(
  ctx: Ctx,
  owner: AuthSession['user'],
  idOrRef: string,
): Promise<{ cardId: string; next: { queued: boolean; text: string; existing?: boolean } }> {
  return withAppendTx(ctx.pool, async (tx) => {
    const visible = await loadManageable(tx, owner, idOrRef);
    // Locked like the CEO's specify, and read again under the lock: a second click waits and then sees the first one's task.
    const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [visible.id])) as Row;
    if (card.status !== 'draft') throw conflict('not_draft', 'only a draft card can be sent to the BA');
    const missing = await cardMissing(tx, card);
    if (missing.length === 0)
      throw conflict('nothing_missing', `${card.ref} has everything it needs: specify it instead`);
    const next = await completeDraft(ctx, tx, card.org_id, owner, card.id, missing);
    if (next.existing)
      throw conflict('already_with_ba', `${card.ref} is already with the BA: wait for it to report`);
    return { cardId: card.id as string, next };
  });
}
