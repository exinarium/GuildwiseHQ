import { randomUUID } from 'node:crypto';
import {
  CHAT_UNREAD_MAX,
  type ChatDto,
  type CreateChatRequest,
  canDirectAgentInOrg,
  chatPreviewText,
  streamId,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleCard, requireProjectMember } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { conflict, notFound } from '../errors.ts';
import { ceoName } from '../push/ceo-name.ts';
import { orgScope, projectScope, userActor, userScope } from './common.ts';
import { statusOf } from './org-keys.ts';

/** The user talking to the DevOps engineer that lives on their own workstation (workstation-targeted work is theirs). */
/** Is the agent allowed on a project of its organization that the user is on? (Members and Guests direct such agents.) */
export async function sharesAllowedProject(db: Queryable, userId: string, agent: Row): Promise<boolean> {
  return !!(await one(
    db,
    `SELECT 1 FROM project_members pm JOIN projects pp ON pp.id = pm.project_id
      WHERE pp.org_id = $2 AND pm.user_id = $1 AND pm.status = 'active'
        AND ($3::uuid[] IS NULL OR pm.project_id = ANY ($3::uuid[]))
      LIMIT 1`,
    [userId, agent.org_id, agent.allowed_project_ids ?? null],
  ));
}

export async function ownsDevopsMachine(
  db: Queryable,
  userId: string,
  agent: { is_devops?: boolean; workstation_id?: string | null },
): Promise<boolean> {
  if (!agent.is_devops || !agent.workstation_id) return false;
  return !!(await one(db, `SELECT 1 FROM workstations WHERE id=$1 AND user_id=$2 AND status='active'`, [
    agent.workstation_id,
    userId,
  ]));
}

export function toChatDto(ctx: Ctx, r: Row, viewerId: string): ChatDto {
  return {
    threadId: r.id,
    title: r.title,
    agentId: r.agent_id,
    agentName: r.agent_name,
    agentRole: r.agent_role,
    projectId: r.project_id,
    cardId: r.card_id,
    cardRef: r.card_ref,
    workstationOnline:
      r.agent_status === 'active' && !!r.workstation_id && ctx.services.runners.isOnline(r.workstation_id),
    createdAt: iso(r.created_at) as string,
    lastMessageAt: iso(r.last_message_at),
    lastMessage: r.last_message_at
      ? {
          authorKind: r.last_author_kind,
          body: chatPreviewText(r.last_body ?? ''),
          at: iso(r.last_message_at) as string,
        }
      : null,
    ...(Number(r.unread_count) > 0 ? { unreadCount: Math.min(Number(r.unread_count), CHAT_UNREAD_MAX) } : {}),
    archived: !!r.archived,
    mine: r.created_by === viewerId,
    ...(r.api_key_id
      ? {
          apiKey: {
            id: String(r.api_key_id),
            name: String(r.api_key_name),
            status: statusOf(
              { revoked_at: r.api_key_revoked_at, expires_at: r.api_key_expires_at },
              ctx.clock.now(),
            ),
          },
        }
      : {}),
  };
}

/**
 * The org Owner sees the Ada chats of the organization's API keys (read-only: the relay only lets the creator write).
 * `viewer` is the SQL parameter of the viewing user.
 */
export const keyAdaThreadVisible = (viewer: string) => `(t.kind = 'chat' AND EXISTS (
  SELECT 1 FROM org_api_keys k JOIN org_members om ON om.org_id = k.org_id AND om.user_id = ${viewer}
     AND om.status = 'active' AND om.role = 'owner'
   WHERE k.operator_user_id = t.created_by AND k.org_id = t.org_id))`;

/** `$1` is the viewing user: `archived` is whether they closed the chat, `unread_count` the agent messages after their read marker. */
const CHAT_SELECT = `
SELECT t.*, a.name AS agent_name, a.role_key AS agent_role, a.status AS agent_status, a.workstation_id,
       c.ref AS card_ref,
       EXISTS (SELECT 1 FROM chat_archives x WHERE x.thread_id = t.id AND x.user_id = $1) AS archived,
       (SELECT count(*) FROM (
          SELECT 1 FROM thread_messages u
           WHERE u.thread_id = t.id AND u.author_kind = 'agent'
             AND u.created_at > COALESCE(
               (SELECT r.read_up_to FROM chat_reads r WHERE r.thread_id = t.id AND r.user_id = $1),
               (SELECT max(w.created_at) FROM thread_messages w
                 WHERE w.thread_id = t.id AND w.author_kind = 'user' AND w.author_user_id = $1),
               '-infinity'::timestamptz)
           LIMIT ${CHAT_UNREAD_MAX}) capped) AS unread_count,
       lm.created_at AS last_message_at, lm.author_kind AS last_author_kind, lm.body AS last_body,
       ak.id AS api_key_id, ak.name AS api_key_name, ak.revoked_at AS api_key_revoked_at,
       ak.expires_at AS api_key_expires_at
  FROM threads t JOIN agents a ON a.id = t.agent_id LEFT JOIN cards c ON c.id = t.card_id
  LEFT JOIN LATERAL (
    SELECT m.created_at, m.author_kind, left(m.body, 1200) AS body FROM thread_messages m
     WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1
  ) lm ON true
  LEFT JOIN LATERAL (
    SELECT k.id, k.name, k.revoked_at, k.expires_at FROM org_api_keys k
     WHERE k.operator_user_id = t.created_by AND k.org_id = t.org_id LIMIT 1
  ) ak ON true`;

/** The user's chat threads plus chats tied to projects they are an active member of, most recently active first. */
export async function listChats(ctx: Ctx, userId: string): Promise<ChatDto[]> {
  const list = await rows(
    ctx.pool,
    `${CHAT_SELECT} WHERE t.kind = 'chat' AND t.deleted_at IS NULL AND (t.created_by = $1 OR t.project_id IN (SELECT project_id FROM project_members WHERE user_id = $1 AND status = 'active') OR ${keyAdaThreadVisible('$1')}) AND a.status <> 'retired'
      ORDER BY COALESCE(lm.created_at, t.created_at) DESC, t.id`,
    [userId],
  );
  return list.map((r) => toChatDto(ctx, r, userId));
}

export async function getChat(ctx: Ctx, userId: string, threadId: string): Promise<ChatDto> {
  const r = (
    await rows(
      ctx.pool,
      `${CHAT_SELECT} WHERE t.id = $2 AND t.kind = 'chat' AND t.deleted_at IS NULL AND (t.created_by = $1 OR t.project_id IN (SELECT project_id FROM project_members WHERE user_id = $1 AND status = 'active') OR ${keyAdaThreadVisible('$1')})`,
      [userId, threadId],
    )
  )[0];
  if (!r) throw notFound('chat not found');
  return toChatDto(ctx, r, userId);
}

/**
 * Starts a conversation with any non-retired agent the user may direct (docs/ARCHITECTURE.md section 14).
 * The optional project/card context is handed to the agent with every message.
 */
export async function createChat(
  ctx: Ctx,
  user: AuthSession['user'],
  req: CreateChatRequest,
): Promise<string> {
  return withAppendTx(ctx.pool, async (tx) => {
    const agent = await one(tx, `SELECT * FROM agents WHERE id=$1 AND status <> 'retired'`, [req.agentId]);
    if (!agent) throw notFound('agent not found');
    const orgRole = await orgRoleOf(tx, user.id, agent.org_id);
    // The DevOps engineer works through the CEO now (docs/design/ceo-front-door.md section 8): no new DevOps chats.
    if (agent.is_devops) {
      // The refusal names the organization's CEO, so only its members get it; anyone else learns nothing.
      if (!orgRole) throw notFound('agent not found');
      const ceo = await ceoName(tx, agent.org_id);
      throw conflict(
        'devops_via_ceo',
        `DevOps works through ${ceo} now: ask ${ceo}, who passes it on to DevOps`,
      );
    }
    const allowed =
      canDirectAgentInOrg({
        orgRole,
        sharesAllowedProject: await sharesAllowedProject(tx, user.id, agent),
      }) || (await ownsDevopsMachine(tx, user.id, agent));
    if (!allowed) throw notFound('agent not found');

    let projectId: string | undefined = req.projectId;
    let cardId: string | undefined;
    if (req.cardId) {
      const { card } = await loadVisibleCard(tx, user.id, req.cardId);
      cardId = card.id;
      projectId = card.project_id;
    } else if (projectId) {
      await requireProjectMember(tx, user.id, projectId);
    }
    const threadId = randomUUID();
    await ctx.store.append(
      [
        {
          streamId: streamId.thread(threadId),
          event: {
            type: 'ChatThreadCreated',
            payload: {
              threadId,
              agentId: agent.id,
              ...(projectId ? { projectId } : {}),
              ...(cardId ? { cardId } : {}),
              title: `Chat with ${agent.name}`,
              createdBy: user.id,
            },
          },
          actor: userActor(user.id),
          scope: projectId ? projectScope(agent.org_id, projectId) : orgScope(agent.org_id),
        },
      ],
      { tx },
    );
    return threadId;
  });
}

async function getChatRow(db: Queryable, userId: string, threadId: string): Promise<Row | undefined> {
  return (
    await rows(
      db,
      `${CHAT_SELECT} WHERE t.id = $2 AND t.kind = 'chat' AND t.deleted_at IS NULL AND (t.created_by = $1 OR t.project_id IN (SELECT project_id FROM project_members WHERE user_id = $1 AND status = 'active') OR ${keyAdaThreadVisible('$1')})`,
      [userId, threadId],
    )
  )[0];
}

const chatScope = (r: Row) => (r.project_id ? projectScope(r.org_id, r.project_id) : orgScope(r.org_id));

/** Close (archive) or restore a chat for the user: it leaves, or returns to, their list. Anyone who can see the chat may. */
export async function setChatArchived(
  ctx: Ctx,
  user: AuthSession['user'],
  threadId: string,
  archived: boolean,
): Promise<ChatDto> {
  await withAppendTx(ctx.pool, async (tx) => {
    const r = await getChatRow(tx, user.id, threadId);
    if (!r) throw notFound('chat not found');
    if (!!r.archived === archived) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.thread(threadId),
          event: {
            type: archived ? 'ChatArchived' : 'ChatRestored',
            payload: { threadId, userId: user.id },
          },
          actor: userActor(user.id),
          scope: chatScope(r),
        },
      ],
      { tx },
    );
  });
  return getChat(ctx, user.id, threadId);
}

/**
 * Marks the chat read for the user up to `upTo` (default and ceiling: its newest message). Idempotent, and the marker
 * never moves back, so nothing is appended when it is already there. The event is user-audience: it reaches only that
 * user's browser sockets (their other devices refetch the list), nobody else's.
 */
export async function markChatRead(
  ctx: Ctx,
  user: AuthSession['user'],
  threadId: string,
  upTo?: string,
): Promise<ChatDto> {
  await withAppendTx(ctx.pool, async (tx) => {
    const r = await getChatRow(tx, user.id, threadId);
    if (!r) throw notFound('chat not found');
    const newest = r.last_message_at ? iso(r.last_message_at) : null;
    if (!newest) return;
    const target = upTo && upTo < newest ? upTo : newest;
    const marker = await one(tx, 'SELECT read_up_to FROM chat_reads WHERE thread_id=$1 AND user_id=$2', [
      threadId,
      user.id,
    ]);
    const current = marker ? iso(marker.read_up_to) : null;
    if (current && current >= target) return;
    await ctx.store.append(
      [
        {
          streamId: streamId.thread(threadId),
          event: { type: 'ChatRead', payload: { threadId, userId: user.id, readUpTo: target } },
          actor: userActor(user.id),
          scope: userScope(user.id),
        },
      ],
      { tx },
    );
  });
  return getChat(ctx, user.id, threadId);
}

/**
 * Closes every open chat of the user in one transaction (one `ChatArchived` per chat, like the single close). Chats in
 * `except` stay, and so does the live CEO standing chat of any organization (it is cleared with "Clear", not archived).
 */
export async function archiveAllChats(
  ctx: Ctx,
  user: AuthSession['user'],
  except: readonly string[] = [],
): Promise<number> {
  return withAppendTx(ctx.pool, async (tx) => {
    const open = await rows(
      tx,
      `${CHAT_SELECT} WHERE t.kind = 'chat' AND t.deleted_at IS NULL AND (t.created_by = $1 OR t.project_id IN (SELECT project_id FROM project_members WHERE user_id = $1 AND status = 'active') OR ${keyAdaThreadVisible('$1')}) AND a.status <> 'retired'
          AND NOT EXISTS (SELECT 1 FROM chat_archives x WHERE x.thread_id = t.id AND x.user_id = $1)
          AND NOT (t.id = ANY ($2::uuid[]))
          AND NOT EXISTS (SELECT 1 FROM ceo_settings cs WHERE cs.chat_thread_id = t.id)`,
      [user.id, [...except]],
    );
    if (open.length === 0) return 0;
    await ctx.store.append(
      open.map((r) => ({
        streamId: streamId.thread(r.id),
        event: { type: 'ChatArchived' as const, payload: { threadId: r.id, userId: user.id } },
        actor: userActor(user.id),
        scope: chatScope(r),
      })),
      { tx },
    );
    return open.length;
  });
}

/**
 * Delete a chat for good (its messages are removed). Only the person who started it may. A chat linked to a card is
 * refused (409 `chat_in_card_history`): its messages are part of that card's history, so the answer there is Close.
 */
export async function deleteChat(ctx: Ctx, user: AuthSession['user'], threadId: string): Promise<void> {
  await withAppendTx(ctx.pool, async (tx) => {
    const r = await getChatRow(tx, user.id, threadId);
    if (!r || r.created_by !== user.id) throw notFound('chat not found');
    if (r.card_id)
      throw conflict(
        'chat_in_card_history',
        `this chat is linked to ${r.card_ref ?? 'a card'} and stays in its history: close it instead`,
      );
    await ctx.store.append(
      [
        {
          streamId: streamId.thread(threadId),
          event: { type: 'ChatDeleted', payload: { threadId, deletedBy: user.id } },
          actor: userActor(user.id),
          scope: chatScope(r),
        },
      ],
      { tx },
    );
  });
}
