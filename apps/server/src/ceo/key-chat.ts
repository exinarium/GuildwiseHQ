import { randomUUID } from 'node:crypto';
import {
  ADA_MESSAGE_RATE,
  type AdaMessageIntent,
  type AdaMessagesPage,
  decodeCursor,
  encodeCursor,
  isAdaMessageStatus,
  type PostAdaMessageRequest,
  type PostAdaMessageResponse,
  type PublicThreadMessage,
  pageLimit,
  streamId,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleCard } from '../authz/scope.ts';
import { orgScope, SYSTEM_ACTOR, userActor } from '../commands/common.ts';
import { assertKeyProject, type OrgKeyAuth } from '../commands/org-keys.ts';
import type { Ctx } from '../context.ts';
import { exec, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { loadCeo } from './state.ts';
import { enqueueWake } from './wakes.ts';

/**
 * Chat with Ada from an organization API key (API-1 D6). The key's message goes into the key's own Ada thread
 * (created by its operator user, never the owner's standing chat) and wakes Ada with an untrusted `operator_message`
 * wake. Ada works it as a wake under her normal rules; the `done` summary of that wake's batch is her reply.
 */

export const OPERATOR_MESSAGE_REASON = 'operator_message';

/**
 * How many unanswered key messages one batch answers at most, oldest first. The rest waits for the next batch
 * (`rewakeUnanswered` after the reply, `settleKeyBatch` after a failure); none is dropped.
 */
export const KEY_BATCH_MESSAGES = 20;
/** How long each key message may be in the brief. */
const BRIEF_TEXT_MAX = 4000;
/**
 * Counted failed attempts after which Ada gives up on a key message: the two tries of its batch, then one later batch
 * with two more tries. A given-up message is `failed` and never taken again; the key may send it again.
 */
export const KEY_MESSAGE_MAX_ATTEMPTS = 4;

/**
 * The key's Ada thread (the newest live chat its operator made with the current CEO agent). With `create`, returns the
 * events that create it when there is none. Serialized per key, so two first messages never make two threads.
 */
export async function keyAdaThread(
  db: Queryable,
  orgId: string,
  ceoAgentId: string,
  key: Pick<OrgKeyAuth, 'keyId' | 'name' | 'operatorUserId'>,
  opts: { create: boolean },
): Promise<{ threadId: string | null; events: AppendInput[] }> {
  if (opts.create)
    await exec(db, `SELECT pg_advisory_xact_lock(hashtext($1))`, [`ada-key-thread:${key.keyId}`]);
  const t = await one(
    db,
    `SELECT id FROM threads WHERE kind='chat' AND org_id=$1 AND agent_id=$2 AND created_by=$3 AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 1`,
    [orgId, ceoAgentId, key.operatorUserId],
  );
  if (t) return { threadId: t.id as string, events: [] };
  if (!opts.create) return { threadId: null, events: [] };
  const agent = await one(db, 'SELECT name FROM agents WHERE id=$1', [ceoAgentId]);
  const threadId = randomUUID();
  return {
    threadId,
    events: [
      {
        streamId: streamId.thread(threadId),
        event: {
          type: 'ChatThreadCreated',
          payload: {
            threadId,
            agentId: ceoAgentId,
            title: `Chat with ${agent?.name ?? 'Ada'} (API key "${key.name}")`.slice(0, 300),
            createdBy: key.operatorUserId,
          },
        },
        actor: userActor(key.operatorUserId),
        scope: orgScope(orgId),
      },
    ],
  };
}

/** 429 when the key delivered more than 20 Ada messages in the last hour. The current request's audit row counts. */
export async function assertAdaMessageRate(ctx: Ctx, key: OrgKeyAuth): Promise<void> {
  const now = ctx.clock.now();
  const n = (
    await one(
      ctx.pool,
      `SELECT count(*)::int AS n FROM org_api_log WHERE key_id=$1 AND operation='ada.message.post' AND status < 400
         AND code IS DISTINCT FROM 'idempotent_replay' AND at >= $2`,
      [key.keyId, new Date(now.getTime() - ADA_MESSAGE_RATE.windowMs)],
    )
  )?.n as number;
  if (n > ADA_MESSAGE_RATE.limit) {
    const retry = Math.ceil(ADA_MESSAGE_RATE.windowMs / 2000);
    throw new HttpError(
      429,
      'rate_limited',
      `at most ${ADA_MESSAGE_RATE.limit} Ada messages per hour per key`,
      { limit: 'ada_messages_per_hour', retryAfterSeconds: retry },
    );
  }
}

async function resolveSubject(
  db: Queryable,
  key: OrgKeyAuth,
  operator: AuthSession['user'],
  subject: PostAdaMessageRequest['subject'],
): Promise<{ cardId?: string; projectId?: string } | undefined> {
  if (!subject || (!subject.cardId && !subject.projectId)) return undefined;
  const out: { cardId?: string; projectId?: string } = {};
  if (subject.projectId) {
    assertKeyProject(key, subject.projectId);
    out.projectId = subject.projectId;
  }
  if (subject.cardId) {
    let card: Row;
    try {
      ({ card } = await loadVisibleCard(db, operator.id, subject.cardId));
    } catch {
      throw notFound('card not found', 'card_not_found');
    }
    assertKeyProject(key, card.project_id as string, 'card_not_found');
    if (out.projectId && out.projectId !== card.project_id)
      throw badRequest('validation_error', 'the card is not in that project');
    out.cardId = card.id as string;
    out.projectId = card.project_id as string;
  }
  return out;
}

/** `POST /api/v1/ada/messages`: stores the message in the key's thread and queues Ada's wake, in one transaction. */
export async function postKeyMessage(
  ctx: Ctx,
  key: OrgKeyAuth,
  operator: AuthSession['user'],
  body: PostAdaMessageRequest,
): Promise<PostAdaMessageResponse> {
  return withAppendTx(ctx.pool, async (tx) => {
    const ceo = await loadCeo(tx, key.orgId);
    if (!ceo?.enabled || !ceo.agentId)
      throw conflict('ada_off', 'Ada is not switched on in this organization');
    const subject = await resolveSubject(tx, key, operator, body.subject);
    const t = await keyAdaThread(tx, key.orgId, ceo.agentId, key, { create: true });
    const threadId = t.threadId as string;
    const messageId = randomUUID();
    const now = ctx.clock.now();
    await ctx.store.append(
      [
        ...t.events,
        {
          streamId: streamId.thread(threadId),
          event: {
            type: 'ThreadMessagePosted',
            payload: {
              threadId,
              messageId,
              authorKind: 'user',
              authorUserId: operator.id,
              kind: 'chat',
              body: body.text,
              data: {
                outside: { source: 'api_key', keyId: key.keyId },
                intent: body.intent,
                ...(subject ? { subject } : {}),
              },
            },
          },
          actor: userActor(operator.id),
          scope: orgScope(key.orgId),
        },
      ],
      { tx },
    );
    // false: the key's earlier wake is still pending and picks this message up too (the brief reads the thread).
    await enqueueWake(
      tx,
      key.orgId,
      {
        reason: OPERATOR_MESSAGE_REASON,
        urgency: 'urgent',
        subjectKind: 'api_key',
        subjectId: key.keyId,
        subjectLabel: `Message from API key "${key.name}"`,
        detail: { keyId: key.keyId, threadId },
        untrusted: true,
      },
      now,
    );
    return { messageId, threadId, wakeQueued: true, ...(ceo.paused ? { adaPaused: true as const } : {}) };
  });
}

/** The key behind an operator batch: every wake of the batch is an `operator_message` of one key. */
export async function operatorBatchThread(
  db: Queryable,
  batchId: string,
): Promise<{ keyId: string; threadId: string } | null> {
  const ws = await rows(db, `SELECT reason, subject_id, detail FROM ceo_wakes WHERE batch_id=$1`, [batchId]);
  if (ws.length === 0 || ws.some((w) => w.reason !== OPERATOR_MESSAGE_REASON)) return null;
  const keys = new Set(ws.map((w) => w.subject_id as string));
  if (keys.size !== 1) return null;
  const threadId = ws.map((w) => (w.detail as { threadId?: string } | null)?.threadId).find(Boolean);
  return threadId ? { keyId: [...keys][0] as string, threadId } : null;
}

export interface KeyBriefMessage {
  id: string;
  text: string;
  intent: AdaMessageIntent;
  subject?: { cardId?: string; projectId?: string };
  at: string;
}

const toBriefMessage = (m: Row): KeyBriefMessage => {
  const d = (m.data ?? {}) as { intent?: string; subject?: { cardId?: string; projectId?: string } };
  return {
    id: m.id as string,
    text: String(m.body).slice(0, BRIEF_TEXT_MAX),
    intent: d.intent === 'act' ? 'act' : 'chat',
    ...(d.subject ? { subject: d.subject } : {}),
    at: new Date(m.created_at).toISOString(),
  };
};

/**
 * The key's messages Ada has not answered yet: those no reply of hers names in `replyTo` and she has not given up on,
 * oldest first, at most `KEY_BATCH_MESSAGES`. (Not "older than her newest reply": a message posted while a batch runs
 * is not answered by that batch.)
 */
export async function unansweredKeyMessages(db: Queryable, threadId: string): Promise<KeyBriefMessage[]> {
  const list = await rows(
    db,
    `SELECT m.id, m.body, m.data, m.created_at FROM thread_messages m
      WHERE m.thread_id=$1 AND m.author_kind='user'
        AND NOT EXISTS (SELECT 1 FROM thread_messages a
                         WHERE a.thread_id=$1 AND a.author_kind='agent' AND a.data->'replyTo' ? m.id::text)
        AND NOT EXISTS (SELECT 1 FROM ada_key_message_attempts f
                         WHERE f.message_id = m.id AND f.thread_id=$1 AND f.failed_at IS NOT NULL)
      ORDER BY m.created_at, m.id LIMIT ${KEY_BATCH_MESSAGES}`,
    [threadId],
  );
  return list.map(toBriefMessage);
}

/**
 * Fixes the messages an operator batch answers, when its wakes are taken: the key's unanswered messages at that moment.
 * Stored on the batch's wakes (`detail.messageIds`), so the brief, the chat-only check and the reply all use the same
 * list, and a message posted while the batch runs waits for the next batch. No-op for any other batch.
 */
export async function snapshotKeyBatch(db: Queryable, batchId: string): Promise<void> {
  const b = await operatorBatchThread(db, batchId);
  if (!b) return;
  const ids = (await unansweredKeyMessages(db, b.threadId)).map((m) => m.id);
  await exec(
    db,
    `UPDATE ceo_wakes SET detail = detail || jsonb_build_object('messageIds', $2::jsonb) WHERE batch_id=$1`,
    [batchId, JSON.stringify(ids)],
  );
}

/** The messages an operator batch answers (its snapshot, see `snapshotKeyBatch`), oldest first. Null for other batches. */
export async function keyBatchMessages(
  db: Queryable,
  batchId: string,
): Promise<{ keyId: string; threadId: string; messages: KeyBriefMessage[] } | null> {
  const b = await operatorBatchThread(db, batchId);
  if (!b) return null;
  const snap = await rows(db, `SELECT detail->'messageIds' AS ids FROM ceo_wakes WHERE batch_id=$1`, [
    batchId,
  ]);
  const ids = [
    ...new Set(snap.flatMap((s) => (Array.isArray(s.ids) ? (s.ids as unknown[]).map(String) : []))),
  ];
  const list = ids.length
    ? await rows(
        db,
        `SELECT id, body, data, created_at FROM thread_messages
          WHERE thread_id=$1 AND author_kind='user' AND id::text = ANY($2::text[]) ORDER BY created_at, id`,
        [b.threadId, ids],
      )
    : [];
  return { ...b, messages: list.map(toBriefMessage) };
}

/** True when every key message an operator batch answers is `intent: chat` (Ada may answer, not act). */
export async function keyBatchChatOnly(db: Queryable, batchId: string): Promise<boolean> {
  const b = await keyBatchMessages(db, batchId);
  if (!b) return false;
  return b.messages.every((m) => m.intent === 'chat');
}

/**
 * After Ada's reply: a key message she did not answer (posted while her batch ran) gets a wake, unless one is pending.
 * Closes the gap where the message's own wake was folded into the wake that batch had already taken.
 */
export async function rewakeUnanswered(
  db: Queryable,
  orgId: string,
  b: { keyId: string; threadId: string },
  now: Date,
): Promise<void> {
  if ((await unansweredKeyMessages(db, b.threadId)).length === 0) return;
  await wakeKey(db, orgId, b, now);
}

async function wakeKey(db: Queryable, orgId: string, b: { keyId: string; threadId: string }, now: Date) {
  const key = await one(db, 'SELECT name FROM org_api_keys WHERE id=$1 AND org_id=$2', [b.keyId, orgId]);
  await enqueueWake(
    db,
    orgId,
    {
      reason: OPERATOR_MESSAGE_REASON,
      urgency: 'urgent',
      subjectKind: 'api_key',
      subjectId: b.keyId,
      subjectLabel: `Message from API key "${key?.name ?? ''}"`,
      detail: { keyId: b.keyId, threadId: b.threadId },
      untrusted: true,
    },
    now,
  );
}

/** The system message's `data` that records Ada giving up on key messages (the give-up record; the web marks them). */
export interface KeyMessagesFailed {
  keyId: string;
  orgId: string;
  messageIds: string[];
  attempts: number;
  batchId: string;
  error: string | null;
}

/**
 * An operator batch ended without its report. A counted failure adds an attempt to each message of its snapshot; a
 * message at KEY_MESSAGE_MAX_ATTEMPTS is given up (failed_at, and a system message in the key's chat naming the key,
 * the organization and the message ids). Then the key's wakes are settled: a wake waits while it still has an
 * unanswered message (a new one if its wakes just failed), none when nothing is left. Returns the events to append.
 */
export async function settleKeyBatch(
  tx: Queryable,
  batch: Row,
  snap: { keyId: string; threadId: string; messages: KeyBriefMessage[] },
  counted: boolean,
  at: Date,
): Promise<AppendInput[]> {
  const orgId = batch.org_id as string;
  const events: AppendInput[] = [];
  const error = batch.error == null ? null : String(batch.error).slice(0, 500);
  if (counted && snap.messages.length > 0) {
    const counts = await rows(
      tx,
      `INSERT INTO ada_key_message_attempts (message_id, org_id, key_id, thread_id, attempts, last_batch_id, last_error, updated_at)
       SELECT unnest($1::uuid[]), $2, $3, $4, 1, $5, $6, $7
       ON CONFLICT (message_id) DO UPDATE SET attempts = ada_key_message_attempts.attempts + 1,
              last_batch_id = EXCLUDED.last_batch_id, last_error = EXCLUDED.last_error, updated_at = EXCLUDED.updated_at
        WHERE ada_key_message_attempts.failed_at IS NULL AND ada_key_message_attempts.org_id = EXCLUDED.org_id
       RETURNING message_id, attempts`,
      [snap.messages.map((m) => m.id), orgId, snap.keyId, snap.threadId, batch.id, error, at],
    );
    const due = counts
      .filter((c) => Number(c.attempts) >= KEY_MESSAGE_MAX_ATTEMPTS)
      .map((c) => c.message_id as string);
    const gaveUp = due.length
      ? (
          await rows(
            tx,
            `UPDATE ada_key_message_attempts SET failed_at=$3 WHERE message_id = ANY($1::uuid[]) AND org_id=$2
                AND failed_at IS NULL RETURNING message_id`,
            [due, orgId, at],
          )
        ).map((g) => g.message_id as string)
      : [];
    if (gaveUp.length) {
      // Keep the snapshot's order (oldest first) in the record.
      const messageIds = snap.messages.map((m) => m.id).filter((id) => gaveUp.includes(id));
      const n = messageIds.length;
      const them = n === 1 ? 'it' : 'them';
      const data: KeyMessagesFailed = {
        keyId: snap.keyId,
        orgId,
        messageIds,
        attempts: KEY_MESSAGE_MAX_ATTEMPTS,
        batchId: batch.id as string,
        error,
      };
      events.push({
        streamId: streamId.thread(snap.threadId),
        event: {
          type: 'ThreadMessagePosted',
          payload: {
            threadId: snap.threadId,
            messageId: randomUUID(),
            authorKind: 'system',
            kind: 'chat',
            body: `Ada could not answer ${n === 1 ? 'a message' : `${n} messages`} from this key after ${KEY_MESSAGE_MAX_ATTEMPTS} attempts and will not try ${them} again. The key can send ${them} again.`,
            data: { keyMessagesFailed: data },
          },
        },
        actor: SYSTEM_ACTOR,
        scope: orgScope(orgId),
      });
    }
  }
  if ((await unansweredKeyMessages(tx, snap.threadId)).length === 0)
    await exec(
      tx,
      `UPDATE ceo_wakes SET status='failed' WHERE org_id=$1 AND reason=$2 AND subject_kind='api_key' AND subject_id=$3
          AND status='pending'`,
      [orgId, OPERATOR_MESSAGE_REASON, snap.keyId],
    );
  else await wakeKey(tx, orgId, snap, at);
  return events;
}

/** The public form of a thread message. Never the stored `data` as such (it holds ids of keys and batches). */
export function toPublicThreadMessage(r: Row, names: { key: string; ada: string }): PublicThreadMessage {
  const d = (r.data ?? {}) as { intent?: string; replyTo?: unknown; outside?: unknown };
  const fromKey = r.author_kind === 'user';
  return {
    id: r.id as string,
    threadId: r.thread_id as string,
    createdAt: new Date(r.created_at).toISOString(),
    author: fromKey ? { kind: 'key', name: names.key } : { kind: 'ada', name: names.ada },
    text: String(r.body),
    ...(fromKey && (d.intent === 'chat' || d.intent === 'act') ? { intent: d.intent } : {}),
    ...(!fromKey && Array.isArray(d.replyTo) ? { replyTo: d.replyTo.map(String) } : {}),
    outside: Boolean(d.outside),
    ...(fromKey && isAdaMessageStatus(r.key_status) ? { status: r.key_status } : {}),
  };
}

/** `GET /api/v1/ada/messages`: the key's thread, oldest first, cursor paged on (created_at, id). */
export async function keyThreadPage(
  ctx: Ctx,
  key: OrgKeyAuth,
  cursor: string | undefined,
  rawLimit: string | undefined,
): Promise<AdaMessagesPage> {
  const limit = pageLimit(rawLimit);
  let after: [string, string] | null = null;
  if (cursor) {
    const c = decodeCursor(cursor);
    if (
      !c ||
      c.length !== 2 ||
      typeof c[0] !== 'string' ||
      typeof c[1] !== 'string' ||
      Number.isNaN(Date.parse(c[0]))
    )
      throw badRequest('validation_error', 'invalid cursor');
    after = [c[0], c[1]];
  }
  const ceo = await loadCeo(ctx.pool, key.orgId);
  if (!ceo?.agentId) return { data: [], nextCursor: null };
  const t = await keyAdaThread(ctx.pool, key.orgId, ceo.agentId, key, { create: false });
  if (!t.threadId) return { data: [], nextCursor: null };
  const agent = await one(ctx.pool, 'SELECT name FROM agents WHERE id=$1', [ceo.agentId]);
  const list = await rows(
    ctx.pool,
    `SELECT m.id, m.thread_id, m.author_kind, m.body, m.data, m.created_at,
            to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
            CASE WHEN m.author_kind <> 'user' THEN NULL
                 WHEN EXISTS (SELECT 1 FROM thread_messages a WHERE a.thread_id = m.thread_id AND a.author_kind='agent'
                                 AND a.data->'replyTo' ? m.id::text) THEN 'answered'
                 WHEN EXISTS (SELECT 1 FROM ada_key_message_attempts f WHERE f.message_id = m.id
                                 AND f.thread_id = m.thread_id AND f.failed_at IS NOT NULL) THEN 'failed'
                 ELSE 'pending' END AS key_status
       FROM thread_messages m
      WHERE m.thread_id=$1 AND m.kind='chat' AND m.author_kind IN ('user','agent')
        AND ($2::timestamptz IS NULL OR (m.created_at, m.id) > ($2::timestamptz, $3::uuid))
      ORDER BY m.created_at, m.id LIMIT $4`,
    [t.threadId, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
  );
  const page = list.slice(0, limit);
  const last = page.at(-1);
  const names = { key: key.name, ada: (agent?.name as string | undefined) ?? 'Ada' };
  return {
    data: page.map((r) => toPublicThreadMessage(r, names)),
    nextCursor:
      list.length > limit && last ? encodeCursor([last.cursor_at as string, last.id as string]) : null,
  };
}
