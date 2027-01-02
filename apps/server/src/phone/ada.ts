import {
  CHAT_ERROR,
  PHONE_ADA_MESSAGES_PER_HOUR,
  type PhoneAdaMessage,
  type PhoneAdaMessagesResponse,
  type PhoneAdaSendRequest,
  type PhoneAdaSendResponse,
} from '@aom/shared';
import { SlidingLimit } from '../auth/limits.ts';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { ceoChatThread } from '../ceo/home.ts';
import { loadCeo } from '../ceo/state.ts';
import type { Ctx } from '../context.ts';
import { one, type Queryable, type Row, rows } from '../db/sql.ts';
import { HttpError } from '../errors.ts';
import { ceoName } from '../push/ceo-name.ts';
import type { PhoneKeyRow } from './keys.ts';

/*
 * The person's own chat with Ada on the phone. Only the organization's Owner chats with Ada; the chat is the Owner's
 * standing thread, created by that person. A message from the phone goes through the chat relay like a browser one,
 * marked as from the phone, and its turn is chat-only: Ada answers in words and acts on nothing.
 */

/** The errors name the organization's CEO agent (`ceoName`): the person can rename Ada. The codes stay. */
const ownerOnly = (name: string) =>
  new HttpError(403, 'ada_owner_only', `Only the organization's Owner chats with ${name}.`);

let messagesPerKey = new SlidingLimit(PHONE_ADA_MESSAGES_PER_HOUR, 3600_000);

/** For tests: forget the per-key message limit. */
export function resetPhoneAdaLimit(): void {
  messagesPerKey = new SlidingLimit(PHONE_ADA_MESSAGES_PER_HOUR, 3600_000);
}

/** Whether Ada is there for this key's person, and why not. */
export async function phoneAdaState(
  db: Queryable,
  key: PhoneKeyRow,
): Promise<{ available: boolean; name: string; reason?: 'owner_only' | 'ada_off' }> {
  const name = await ceoName(db, key.org_id);
  if ((await orgRoleOf(db, key.user_id, key.org_id)) !== 'owner')
    return { available: false, name, reason: 'owner_only' };
  const ceo = await loadCeo(db, key.org_id);
  if (!ceo?.enabled) return { available: false, name, reason: 'ada_off' };
  return { available: true, name };
}

/** The standing Ada thread of the person, when there is one and the person made it; null otherwise. */
export async function phoneAdaThreadOf(db: Queryable, key: PhoneKeyRow): Promise<string | null> {
  if ((await orgRoleOf(db, key.user_id, key.org_id)) !== 'owner') return null;
  const ceo = await loadCeo(db, key.org_id);
  if (!ceo?.chatThreadId) return null;
  const t = await one(
    db,
    `SELECT id FROM threads WHERE id=$1 AND org_id=$2 AND kind='chat' AND created_by=$3 AND agent_id=$4 AND deleted_at IS NULL`,
    [ceo.chatThreadId, key.org_id, key.user_id, ceo.agentId],
  );
  return t ? (t.id as string) : null;
}

function toMessage(m: Row, adaName: string): PhoneAdaMessage {
  const data = (m.data ?? {}) as Record<string, unknown>;
  if (m.author_kind === 'user')
    return {
      id: m.id,
      author: 'you',
      text: m.body,
      createdAt: new Date(m.created_at).toISOString(),
      fromPhone: data.via === 'phone',
      queued: data.queued === true,
    };
  return {
    id: m.id,
    author: 'ada',
    authorName: adaName,
    text: m.body,
    createdAt: new Date(m.created_at).toISOString(),
  };
}

const CHAT_ROWS = `kind='chat' AND ((author_kind='user' AND author_user_id=$2) OR author_kind='agent')`;

/** The chat, oldest first, a page before the message `before` (the newest page when absent). */
export async function phoneAdaMessages(
  ctx: Ctx,
  key: PhoneKeyRow,
  q: { before?: string | undefined; limit?: number | undefined },
): Promise<PhoneAdaMessagesResponse> {
  const name = await ceoName(ctx.pool, key.org_id);
  if ((await orgRoleOf(ctx.pool, key.user_id, key.org_id)) !== 'owner') throw ownerOnly(name);
  const threadId = await phoneAdaThreadOf(ctx.pool, key);
  if (!threadId) return { threadId: null, data: [], olderCursor: null };
  const limit = q.limit ?? 30;
  const before = q.before
    ? await one(ctx.pool, `SELECT created_at, id FROM thread_messages WHERE id=$1 AND thread_id=$2`, [
        q.before,
        threadId,
      ])
    : null;
  if (q.before && !before) throw new HttpError(400, 'invalid_cursor', 'that cursor is not valid');
  const list = await rows(
    ctx.pool,
    `SELECT id, author_kind, body, data, created_at FROM thread_messages
      WHERE thread_id=$1 AND ${CHAT_ROWS}
        AND ($3::timestamptz IS NULL OR (created_at, id) < ($3::timestamptz, $4::uuid))
      ORDER BY created_at DESC, id DESC LIMIT $5`,
    [threadId, key.user_id, before?.created_at ?? null, before?.id ?? null, limit + 1],
  );
  const more = list.length > limit;
  const page = list.slice(0, limit).reverse();
  return {
    threadId,
    data: page.map((m) => toMessage(m, name)),
    olderCursor: more && page[0] ? (page[0].id as string) : null,
  };
}

const SEND_ERRORS: Record<string, (name: string) => HttpError> = {
  [CHAT_ERROR.busy]: (name) =>
    new HttpError(409, 'ada_busy', `${name} is answering. Send it again after the answer.`),
  [CHAT_ERROR.unknownThread]: ownerOnly,
};

/** Sends a text to Ada as the person, from the phone. The same clientMsgId again returns the stored message. */
export async function sendPhoneAdaMessage(
  ctx: Ctx,
  key: PhoneKeyRow,
  user: AuthSession['user'],
  req: PhoneAdaSendRequest,
): Promise<{ status: 200 | 202; body: PhoneAdaSendResponse }> {
  const state = await phoneAdaState(ctx.pool, key);
  const name = state.name;
  if (state.reason === 'owner_only') throw ownerOnly(name);
  if (state.reason === 'ada_off')
    throw new HttpError(409, 'ada_off', `${name} is not switched on in this organization.`);
  const threadId = await ceoChatThread(ctx, user, key.org_id);
  const again = await one(
    ctx.pool,
    `SELECT id, author_kind, body, data, created_at FROM thread_messages
      WHERE thread_id=$1 AND author_kind='user' AND author_user_id=$2 AND data->>'clientMsgId'=$3`,
    [threadId, key.user_id, req.clientMsgId],
  );
  if (again) {
    const message = toMessage(again, name);
    return { status: 200, body: { message, queued: message.queued === true } };
  }
  messagesPerKey.hit(key.id);
  const r = await ctx.services.chat.sendFromPhone(key.user_id, threadId, {
    body: req.text,
    clientMsgId: req.clientMsgId,
    phoneKeyId: key.id,
  });
  if (!r.sent) {
    const reason = r.reason ?? CHAT_ERROR.runnerError;
    throw (
      SEND_ERRORS[reason] ??
      ((n: string) => new HttpError(409, 'ada_unavailable', `${n} cannot take a message now.`, { reason }))
    )(name);
  }
  const stored = await one(
    ctx.pool,
    'SELECT id, author_kind, body, data, created_at FROM thread_messages WHERE id=$1',
    [r.sent.messageId],
  );
  const message: PhoneAdaMessage = stored
    ? toMessage(stored, name)
    : {
        id: r.sent.messageId,
        author: 'you',
        text: req.text,
        createdAt: ctx.clock.now().toISOString(),
        fromPhone: true,
        queued: r.sent.queued,
      };
  return { status: 202, body: { message, queued: r.sent.queued } };
}
