import { randomUUID } from 'node:crypto';
import {
  ANSWER_UNDO_WINDOW_MS,
  type DeskActionKind,
  type DirectAnswerResponse,
  type PushPayload,
  streamId,
  type UndoAnswerResponse,
  WATCH_WORDS,
} from '@aom/shared';
import { signValue, verifySigned } from '../auth/secrets.ts';
import { type AuthSession, sessionOfUser } from '../auth/sessions.ts';
import { decideStepFromWatch } from '../commands/approval.ts';
import { cardMessage, orgScope, userActor } from '../commands/common.ts';
import { answerDeskItem, resolveDeskItem } from '../commands/desk.ts';
import type { Ctx } from '../context.ts';
import { one, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { withDecisionDevice } from '../desk/decision-device.ts';
import { conflict, forbidden, gone, HttpError, notFound } from '../errors.ts';
import { DESK_VISIBLE } from '../queries/desk.ts';
import { type DeviceKeyRow, keyLive } from '../watch/keys.ts';
import { itemVersion, loadWatchItem, watchChoicesOf, watchLevelOf } from '../watch/prompts.ts';
import { answerSettingFor } from './answer-setting.ts';
import {
  directRefusal,
  labelOf,
  loadDeskItemForPush,
  loadToken,
  mayAct,
  pushActionsFor,
  type TokenRow,
} from './desk-actions.ts';
import { deskNoticeText, fitNotice } from './notifier.ts';
import { deviceLabel, sendToUser } from './sender.ts';

export const UNDO_PURPOSE = 'desk-undo';
/** Unexpected delivery errors are retried this many times before the held answer is given up. */
const MAX_ATTEMPTS = 5;

type Outcome = 'applied' | 'refused' | 'undone' | 'delivered' | 'not_now';

interface Device {
  deviceId: string | null;
  deviceLabel: string;
}

interface AuditFields {
  orgId: string;
  deskItemId: string;
  userId: string;
  action: string;
  outcome: Outcome;
  reason?: string | undefined;
  attemptedBy?: string | undefined;
  device?: Device | undefined;
  pendingId?: string | undefined;
  undoUntil?: Date | undefined;
  /** Where it was taken: a notification button (the default) or the watch. */
  channel?: 'notification' | 'watch' | undefined;
  /** A watch answer: the prompt it answered and the words. */
  promptId?: string | undefined;
  words?: string | undefined;
}

export function auditEvent(a: AuditFields, actorId: string) {
  return {
    streamId: streamId.desk(a.deskItemId),
    event: {
      type: 'DeskNotificationActionTaken' as const,
      payload: {
        orgId: a.orgId,
        deskItemId: a.deskItemId,
        userId: a.userId,
        action: a.action.slice(0, 80),
        outcome: a.outcome,
        channel: a.channel ?? ('notification' as const),
        ...(a.reason ? { reason: a.reason.slice(0, 200) } : {}),
        ...(a.attemptedBy ? { attemptedBy: a.attemptedBy } : {}),
        ...(a.device?.deviceId ? { deviceId: a.device.deviceId } : {}),
        ...(a.device?.deviceLabel ? { deviceLabel: a.device.deviceLabel.slice(0, 80) } : {}),
        ...(a.pendingId ? { pendingId: a.pendingId } : {}),
        ...(a.undoUntil ? { undoUntil: a.undoUntil.toISOString() } : {}),
        ...(a.promptId ? { promptId: a.promptId } : {}),
        ...(a.words ? { words: a.words.slice(0, 500) } : {}),
      },
    },
    actor: userActor(actorId),
    scope: orgScope(a.orgId),
  };
}

export type { AuditFields };

export const audit = (ctx: Ctx, a: AuditFields, actorId: string, tx?: Tx) =>
  ctx.store.append([auditEvent(a, actorId)], tx ? { tx } : undefined);

/** The tapping device: the person's own push subscription with that endpoint, else a label from the user agent. */
async function deviceOf(
  ctx: Ctx,
  userId: string,
  endpoint: string | undefined,
  userAgent: string | undefined,
): Promise<Device> {
  const sub = endpoint
    ? await one<{ id: string; label: string }>(
        ctx.pool,
        'SELECT id, label FROM push_subscriptions WHERE endpoint=$1 AND user_id=$2',
        [endpoint, userId],
      )
    : null;
  return { deviceId: sub?.id ?? null, deviceLabel: sub?.label ?? deviceLabel(userAgent) };
}

/** Who carries on once the answer is given: the asking agent, or the team. */
export async function whoCarriesOn(ctx: Ctx, item: Row): Promise<string> {
  if (!item.asked_by_agent_id) return 'The team';
  const a = await one<{ name: string }>(ctx.pool, 'SELECT name FROM agents WHERE id=$1', [
    item.asked_by_agent_id,
  ]);
  return a?.name ?? 'The team';
}

export const outcomeOf = (action: DeskActionKind): DirectAnswerResponse['outcome'] =>
  action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'answered';

/**
 * A notification button on a routine item (POST /api/m/desk/:token/direct). The signed-in person must be the token's;
 * the token is the existing single-use, 15-minute one. The server alone decides the item is routine. Nothing is applied
 * now: the answer is held for the undo window and delivered by deliverDuePendingAnswers. Every outcome is audited.
 */
export async function applyDirectAnswer(
  ctx: Ctx,
  user: AuthSession['user'],
  token: string,
  opts: { endpoint?: string | undefined; userAgent?: string | undefined } = {},
): Promise<DirectAnswerResponse> {
  const t = await loadToken(ctx, token);
  const device = await deviceOf(ctx, user.id, opts.endpoint, opts.userAgent);
  const base = { orgId: t.org_id, deskItemId: t.desk_item_id, userId: t.user_id, action: t.action, device };
  const refuse = async (reason: string, err: HttpError): Promise<never> => {
    await audit(
      ctx,
      { ...base, outcome: 'refused', reason, attemptedBy: user.id !== t.user_id ? user.id : undefined },
      user.id,
    ).catch((e) => ctx.log.warn({ err: e }, 'audit failed'));
    throw err;
  };
  if (t.user_id !== user.id)
    return refuse(
      'wrong_user',
      forbidden('this button was sent to another person: sign in as the person it was sent to'),
    );
  const now = ctx.clock.now();
  if (t.used_at !== null) return refuse('used', conflict('link_used', 'this button was already used'));
  if (t.expires_at.getTime() <= now.getTime())
    return refuse('expired', gone('expired', 'this button expired: open the Desk to decide'));
  // Off: the token stays unspent, so the worker can open the confirm page with the same link.
  if (!(await answerSettingFor(ctx, user.id)).enabled)
    return refuse('setting_off', conflict('setting_off', 'answering from notifications is turned off'));

  const deadline = new Date(now.getTime() + ANSWER_UNDO_WINDOW_MS);
  const pendingId = randomUUID();
  const done = await withAppendTx(
    ctx.pool,
    async (tx): Promise<{ item: Row } | { refusal: [string, HttpError] }> => {
      const item = await one(
        tx,
        `SELECT d.*, c.owner_user_id AS card_owner, c.decision_policy AS card_policy
         FROM desk_items d LEFT JOIN cards c ON c.id = d.card_id WHERE d.id=$1 FOR UPDATE OF d`,
        [t.desk_item_id],
      );
      // Every refusal from here on spends the token: a refused attempt cannot be tried again with it.
      const spend = () =>
        tx.query(
          `UPDATE desk_action_tokens SET used_at=$2 WHERE id=$1 AND used_at IS NULL AND expires_at > $2`,
          [t.id, now],
        );
      const no = async (code: string, err: HttpError) => {
        await spend();
        return { refusal: [code, err] as [string, HttpError] };
      };
      if (!item) return no('missing', notFound('desk item not found', 'missing'));
      if (item.status !== 'open')
        return no('already_answered', conflict('already_answered', 'somebody decided this already'));
      if (!(await mayAct(ctx, user.id, item)))
        return no('not_allowed', new HttpError(403, 'not_allowed', 'you can no longer answer this item'));
      const refusal = directRefusal(item, t.action);
      if (refusal === 'passkey_level')
        return no(
          'passkey_level',
          new HttpError(
            403,
            'passkey_level',
            'this decision needs your passkey: open it on your phone or computer',
          ),
        );
      if (refusal) return no(refusal, conflict(refusal, 'this answer cannot be given from a notification'));
      const held = await one(
        tx,
        `SELECT 1 FROM desk_pending_answers WHERE desk_item_id=$1 AND state='pending'`,
        [item.id],
      );
      if (held)
        return no('pending', conflict('pending', 'an answer to this item is already waiting to be sent'));
      const spent = await spend();
      if (!spent.rowCount)
        return { refusal: ['used', conflict('link_used', 'this button was already used')] };
      await tx.query(
        `INSERT INTO desk_pending_answers (id, org_id, desk_item_id, user_id, token_id, action, answer_label,
         subscription_id, device_label, created_at, deadline, state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending')`,
        [
          pendingId,
          t.org_id,
          item.id,
          user.id,
          t.id,
          t.action,
          labelOf(item, t.action),
          device.deviceId,
          device.deviceLabel,
          now,
          deadline,
        ],
      );
      await audit(ctx, { ...base, outcome: 'applied', pendingId, undoUntil: deadline }, user.id, tx);
      return { item };
    },
  );
  if ('refusal' in done) return refuse(done.refusal[0], done.refusal[1]);
  return {
    pendingId,
    deskItemId: done.item.id,
    outcome: outcomeOf(t.action),
    actionLabel: labelOf(done.item, t.action),
    who: await whoCarriesOn(ctx, done.item),
    undoToken: await signValue(ctx, UNDO_PURPOSE, pendingId),
    undoUntil: deadline.toISOString(),
  };
}

interface PendingRow extends Row {
  id: string;
  org_id: string;
  desk_item_id: string;
  user_id: string;
  action: DeskActionKind;
  answer_label: string;
  subscription_id: string | null;
  device_label: string;
  deadline: Date;
  state: 'pending' | 'undone' | 'delivered' | 'failed';
  attempts: number;
  /** A watch answer: the key, the prompt and the words (null on a notification answer). */
  device_key_id?: string | null;
  prompt_id?: string | null;
  words?: string | null;
}

const pendingBase = (p: PendingRow) => ({
  orgId: p.org_id,
  deskItemId: p.desk_item_id,
  userId: p.user_id,
  action: p.action,
  pendingId: p.id,
  device: { deviceId: p.device_key_id ?? p.subscription_id, deviceLabel: p.device_label },
  ...(p.device_key_id
    ? {
        channel: 'watch' as const,
        ...(p.prompt_id ? { promptId: p.prompt_id } : {}),
        ...(p.words ? { words: p.words } : {}),
      }
    : {}),
});

/**
 * Undoes one held answer of `userId` while its window is open: true when it was undone. The core of both undo paths
 * (the phone's Undo and the watch's Undo); the callers check the token and the person first.
 */
export async function undoHeldAnswer(ctx: Ctx, userId: string, p: PendingRow): Promise<boolean> {
  const now = ctx.clock.now();
  return withAppendTx(ctx.pool, async (tx) => {
    const r = await tx.query(
      `UPDATE desk_pending_answers SET state='undone', settled_at=$2
        WHERE id=$1 AND state='pending' AND deadline > $2`,
      [p.id, now],
    );
    if (!r.rowCount) return false;
    await audit(ctx, { ...pendingBase(p), outcome: 'undone' }, userId, tx);
    return true;
  });
}

export type { PendingRow };

/**
 * Undo (POST /api/m/desk/undo/:undoToken): the signed id of one held answer, returned only to the worker that tapped.
 * Works once, for its own person, until the deadline. Returns the original notification with fresh buttons.
 */
export async function undoDirectAnswer(
  ctx: Ctx,
  user: AuthSession['user'],
  undoToken: string,
): Promise<UndoAnswerResponse> {
  const id = await verifySigned(ctx, UNDO_PURPOSE, undoToken);
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw notFound('this undo is not valid', 'bad_token');
  const p = await one<PendingRow>(ctx.pool, 'SELECT * FROM desk_pending_answers WHERE id=$1', [id]);
  if (!p) throw notFound('this undo is not valid', 'bad_token');
  const refuse = async (reason: string, err: HttpError): Promise<never> => {
    await audit(
      ctx,
      {
        ...pendingBase(p),
        outcome: 'refused',
        reason,
        attemptedBy: user.id !== p.user_id ? user.id : undefined,
      },
      user.id,
    ).catch((e) => ctx.log.warn({ err: e }, 'audit failed'));
    throw err;
  };
  if (p.user_id !== user.id)
    return refuse('wrong_user', forbidden('this answer was given by another person'));
  const undone = await undoHeldAnswer(ctx, user.id, p);
  if (!undone)
    return refuse(
      p.state === 'undone' ? 'already_undone' : 'too_late',
      gone('too_late', 'too late to undo: the answer was already sent'),
    );
  const item = await loadDeskItemForPush(ctx, p.desk_item_id);
  if (!item) throw notFound('desk item not found');
  // the same words as the original notification
  const words = fitNotice(deskNoticeText(item));
  return {
    deskItemId: item.id,
    title: words.title,
    body: words.body,
    url: `/desk#desk-item-${item.id}`,
    actions: (await pushActionsFor(ctx, user.id, item.id)).slice(0, 3),
  };
}

/** Not now (POST /api/m/desk/not-now): the notification goes away, nothing changes on the item; never a passkey. */
export async function notNow(
  ctx: Ctx,
  user: AuthSession['user'],
  deskItemId: string,
  opts: { endpoint?: string | undefined; userAgent?: string | undefined } = {},
): Promise<{ ok: true }> {
  const item = await one(
    ctx.pool,
    `SELECT d.id, d.org_id FROM desk_items d WHERE d.id = $2 AND ${DESK_VISIBLE}`,
    [user.id, deskItemId],
  );
  if (!item) throw notFound('desk item not found');
  const device = await deviceOf(ctx, user.id, opts.endpoint, opts.userAgent);
  await audit(
    ctx,
    {
      orgId: item.org_id,
      deskItemId: item.id,
      userId: user.id,
      action: 'not_now',
      outcome: 'not_now',
      device,
    },
    user.id,
  );
  return { ok: true };
}

/** The held answer was undone (or settled elsewhere) between the deadline check and the commit: roll the answer back. */
class PendingGone extends Error {}

const FAILED_WORDS: Record<string, { title: string; body: string }> = {
  already_answered: {
    title: 'Already decided',
    body: 'Somebody decided this already. Open the Desk to see how.',
  },
  passkey_level: { title: 'Needs your passkey', body: 'Open it on your phone or computer to decide.' },
};
const NOT_ANSWERED = {
  title: 'Not answered',
  body: 'You can no longer answer this. Open the Desk to see it.',
};

export async function settleFailed(ctx: Ctx, p: PendingRow, reason: string, notify: boolean): Promise<void> {
  const r = await ctx.pool.query(
    `UPDATE desk_pending_answers SET state='failed', settled_at=$2, reason=$3 WHERE id=$1 AND state='pending'`,
    [p.id, ctx.clock.now(), reason],
  );
  if (!r.rowCount) return;
  await audit(ctx, { ...pendingBase(p), outcome: 'refused', reason }, p.user_id).catch((e) =>
    ctx.log.warn({ err: e }, 'audit failed'),
  );
  if (!notify) return;
  const words = FAILED_WORDS[reason] ?? NOT_ANSWERED;
  const payload: PushPayload = {
    ...words,
    url: `/desk#desk-item-${p.desk_item_id}`,
    tag: `desk_blocking:${p.desk_item_id}`,
    badge: 0,
    deskItemId: p.desk_item_id,
  };
  await sendToUser(ctx, p.user_id, payload).catch(() => undefined);
}

/** Delivers one held answer whose window closed: the normal answer, as the person, in one transaction with `delivered`. */
async function deliverOne(ctx: Ctx, p: PendingRow): Promise<void> {
  if (p.device_key_id) return deliverWatchAnswer(ctx, p);
  const u = await one<{ status: string }>(ctx.pool, 'SELECT status FROM users WHERE id=$1', [p.user_id]);
  if (!u || u.status !== 'active') return settleFailed(ctx, p, 'user_inactive', false);
  const item = await loadDeskItemForPush(ctx, p.desk_item_id);
  if (!item) return settleFailed(ctx, p, 'missing', true);
  if (item.status !== 'open') {
    // Answered on the Desk during the window: tell the person only when it was somebody else.
    return settleFailed(ctx, p, 'already_answered', item.answered_by !== p.user_id);
  }
  if (directRefusal(item, p.action) === 'passkey_level') return settleFailed(ctx, p, 'passkey_level', true);
  const user = (await sessionOfUser(ctx, p.user_id)).user;
  const now = ctx.clock.now();
  const withinTx = async (tx: Tx) => {
    const r = await tx.query(
      `UPDATE desk_pending_answers SET state='delivered', settled_at=$2 WHERE id=$1 AND state='pending' AND deadline <= $2`,
      [p.id, now],
    );
    if (!r.rowCount) throw new PendingGone();
    await audit(ctx, { ...pendingBase(p), outcome: 'delivered' }, p.user_id, tx);
  };
  try {
    // Answered with a notification button: recorded as a one-tap answer (the delivery runs outside any request).
    await withDecisionDevice('one_tap_link', async () => {
      if (p.action === 'approve' || p.action === 'reject')
        await resolveDeskItem(
          ctx,
          user,
          item.id,
          { resolution: p.action === 'approve' ? 'approved' : 'rejected', note: 'From the notification' },
          { withinTx },
        );
      else
        await answerDeskItem(
          ctx,
          user,
          item.id,
          {
            answer: p.answer_label,
            optionId: p.action.slice('option:'.length),
            ledger: { scope: 'decision' },
          },
          { withinTx },
        );
    });
  } catch (err) {
    if (err instanceof PendingGone) return;
    if (err instanceof HttpError) {
      const reason =
        err.code === 'forbidden' ? 'not_allowed' : err.code === 'not_found' ? 'missing' : err.code;
      return settleFailed(ctx, p, reason, true);
    }
    ctx.log.error({ err, id: p.id }, 'held answer delivery failed');
    const r = await one<{ attempts: number }>(
      ctx.pool,
      `UPDATE desk_pending_answers SET attempts=attempts+1 WHERE id=$1 AND state='pending' RETURNING attempts`,
      [p.id],
    );
    if (r && r.attempts >= MAX_ATTEMPTS) await settleFailed(ctx, p, 'error', true);
  }
}

/** Turns an error of a delivery into its settled reason (the same mapping for both paths). */
async function deliveryFailed(ctx: Ctx, p: PendingRow, err: unknown): Promise<void> {
  if (err instanceof PendingGone) return;
  if (err instanceof HttpError) {
    const reason = err.code === 'forbidden' ? 'not_allowed' : err.code === 'not_found' ? 'missing' : err.code;
    return settleFailed(ctx, p, reason, true);
  }
  ctx.log.error({ err, id: p.id }, 'held answer delivery failed');
  const r = await one<{ attempts: number }>(
    ctx.pool,
    `UPDATE desk_pending_answers SET attempts=attempts+1 WHERE id=$1 AND state='pending' RETURNING attempts`,
    [p.id],
  );
  if (r && r.attempts >= MAX_ATTEMPTS) await settleFailed(ctx, p, 'error', true);
}

/**
 * Delivers a held answer given from the watch: the key must still be live, the item still routine and the choice still
 * one of its watch choices (re-checked from the row). Recorded with device `watch` and the watch mark; a design approval
 * goes through the card's approval command; the card thread says it came from the watch.
 */
async function deliverWatchAnswer(ctx: Ctx, p: PendingRow): Promise<void> {
  const key = await one<DeviceKeyRow>(ctx.pool, 'SELECT * FROM device_keys WHERE id=$1', [p.device_key_id]);
  if (!key || !keyLive(key, ctx.clock.now())) return settleFailed(ctx, p, 'revoked', true);
  const u = await one<{ status: string; display_name: string | null }>(
    ctx.pool,
    'SELECT status, display_name FROM users WHERE id=$1',
    [p.user_id],
  );
  if (!u || u.status !== 'active') return settleFailed(ctx, p, 'user_inactive', false);
  const item = await loadWatchItem(ctx.pool, p.desk_item_id);
  if (!item) return settleFailed(ctx, p, 'missing', true);
  if (item.status !== 'open') return settleFailed(ctx, p, 'already_answered', item.answered_by !== p.user_id);
  if (watchLevelOf(item) !== 'routine') return settleFailed(ctx, p, 'passkey_level', true);
  if (!watchChoicesOf(item).some((c) => c.id === p.action)) return settleFailed(ctx, p, 'not_on_watch', true);
  // The item must still read as it did on the watch: a question whose words or options changed in the hold is not answered.
  const prompt = p.prompt_id
    ? await one<{ item_version: string }>(ctx.pool, 'SELECT item_version FROM watch_prompts WHERE id=$1', [
        p.prompt_id,
      ])
    : undefined;
  if (!prompt || prompt.item_version !== itemVersion(item)) return settleFailed(ctx, p, 'stale', true);
  const user = (await sessionOfUser(ctx, p.user_id)).user;
  const now = ctx.clock.now();
  const words = p.words ?? `[tapped] ${p.answer_label}`;
  const mark = {
    deviceKeyId: p.device_key_id as string,
    deviceLabel: p.device_label.slice(0, 80),
    promptId: (p.prompt_id ?? p.id) as string,
    words: words.slice(0, 500),
  };
  const name = u.display_name ?? user.displayName ?? 'the owner';
  const withinTx = async (tx: Tx) => {
    const r = await tx.query(
      `UPDATE desk_pending_answers SET state='delivered', settled_at=$2 WHERE id=$1 AND state='pending' AND deadline <= $2`,
      [p.id, now],
    );
    if (!r.rowCount) throw new PendingGone();
    await audit(ctx, { ...pendingBase(p), outcome: 'delivered' }, p.user_id, tx);
    if (item.card_id) {
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [item.card_id]);
      if (card)
        await ctx.store.append(
          [
            cardMessage(
              card,
              { kind: 'user', userId: p.user_id },
              'answer',
              `${WATCH_WORDS.fromWatchLine(name, mark.words)} (${p.answer_label}, ${mark.deviceLabel})`,
              { deskItemId: item.id, watch: { promptId: mark.promptId, deviceKeyId: mark.deviceKeyId } },
            ),
          ],
          { tx },
        );
    }
  };
  try {
    await withDecisionDevice('watch', async () => {
      if (item.subkind === 'approval_step') {
        const approve = p.action === 'approve';
        const note = approve
          ? `Approved from the watch: "${mark.words}"`
          : p.words
            ? `Sent back from the watch: "${p.words}"`
            : 'Sent back from the watch without a comment: ask on the Desk what to change.';
        const r = await decideStepFromWatch(
          ctx,
          user,
          item.card_id,
          approve ? 'approved' : 'sent_back',
          note,
          {
            watch: mark,
            withinTx,
          },
        );
        if (r === 'stale') await settleFailed(ctx, p, 'stale', true);
      } else if (p.action === 'approve' || p.action === 'reject')
        await resolveDeskItem(
          ctx,
          user,
          item.id,
          { resolution: p.action === 'approve' ? 'approved' : 'rejected', note: 'From the watch' },
          { withinTx, watch: mark },
        );
      else
        await answerDeskItem(
          ctx,
          user,
          item.id,
          {
            answer: p.answer_label,
            optionId: p.action.slice('option:'.length),
            ledger: { scope: 'decision' },
          },
          { withinTx, watch: mark },
        );
    });
  } catch (err) {
    await deliveryFailed(ctx, p, err);
  }
}

/** Delivers every held answer whose undo window has closed. Called every few seconds and once at start. */
export async function deliverDuePendingAnswers(ctx: Ctx, limit = 50): Promise<number> {
  const due = await rows<PendingRow>(
    ctx.pool,
    `SELECT * FROM desk_pending_answers WHERE state='pending' AND deadline <= $1 ORDER BY deadline LIMIT $2`,
    [ctx.clock.now(), limit],
  );
  for (const p of due)
    await deliverOne(ctx, p).catch((err) => ctx.log.error({ err, id: p.id }, 'held answer delivery failed'));
  return due.length;
}

/**
 * Runs the delivery every 5 seconds and once at start (after a restart, anything already due goes at once). Its own
 * timer, never the scheduler's chain, so a held answer goes between 30 and about 35 seconds after the tap.
 */
export function startPendingAnswerWorker(ctx: Ctx, everyMs = 5_000): { stop: () => void } {
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    deliverDuePendingAnswers(ctx)
      .catch((err) => ctx.log.error({ err }, 'held answers'))
      .finally(() => {
        busy = false;
      });
  };
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
