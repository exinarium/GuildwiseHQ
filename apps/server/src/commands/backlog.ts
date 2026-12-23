import { randomUUID } from 'node:crypto';
import {
  type Actor,
  type ApiScope,
  BACKLOG_CARD_PRIORITY,
  BACKLOG_SEND_MAX,
  BACKLOG_SUGGEST_PER_SHIFT,
  type BacklogFilter,
  type BacklogItemDto,
  type BacklogLinkedCard,
  type BacklogSendResult,
  BacklogSuggestParams,
  backlogContextBlock,
  CreateBacklogItemRequest,
  effectiveScopes,
  filterBacklog,
  isOrgManager,
  keyTextReplaced,
  type OutsideMark,
  type PatchBacklogItemRequest,
  streamId,
} from '@aom/shared';
import { orgRoleOf } from '../auth/org-context.ts';
import type { AuthSession } from '../auth/sessions.ts';
import { loadVisibleProject, visibleProjectIds } from '../authz/scope.ts';
import type { Ctx } from '../context.ts';
import { iso, one, type Queryable, type Row, rows } from '../db/sql.ts';
import { type Tx, withAppendTx } from '../db/tx.ts';
import { conflict, forbidden, HttpError, notFound, unprocessable } from '../errors.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { baIntakeIn } from './ba-intake.ts';
import { projectScope, SYSTEM_ACTOR, userActor } from './common.ts';
import { hasActiveBa } from './spec-card.ts';

const ITEM_SELECT = `SELECT b.*, p.key AS project_key,
  (SELECT u.display_name FROM users u WHERE u.id = b.source_user_id AND u.kind='operator') AS source_operator_name
  FROM backlog_items b JOIN projects p ON p.id = b.project_id`;

export function backlogItemDto(r: Row, links: BacklogLinkedCard[] = []): BacklogItemDto {
  return {
    id: r.id,
    projectId: r.project_id,
    projectKey: r.project_key,
    title: r.title,
    description: r.description,
    priority: r.priority,
    tags: r.tags ?? [],
    flagged: r.flagged,
    status: r.status,
    source:
      r.source_kind === 'agent'
        ? {
            kind: 'agent',
            agentId: r.source_agent_id,
            agentName: r.source_agent_name ?? 'An agent',
            cardRef: r.source_card_ref ?? null,
          }
        : {
            kind: 'owner',
            ...(r.source_card_ref ? { cardRef: r.source_card_ref as string } : {}),
            ...(r.source_operator_name ? { operatorName: r.source_operator_name as string } : {}),
          },
    ...(r.outside_title || r.outside_description
      ? { outside: { title: Boolean(r.outside_title), description: Boolean(r.outside_description) } }
      : {}),
    cardRef: r.card_ref ?? null,
    cardId: r.card_id ?? null,
    linkedCards: links,
    droppedByCardRef: r.dropped_by_card_ref ?? null,
    dropReason: r.drop_reason ?? null,
    droppedBy: r.dropped_by ?? null,
    // The owner kept the item open ("Keep them open", or the undo of a park or next batch): Ada's verdict no longer
    // applies to it, so it carries none. The item's columns and the verdict history stay (the sweep reads them).
    triage:
      r.triage_verdict && r.triage_state !== 'owner_kept'
        ? {
            verdict: r.triage_verdict,
            state: r.triage_state,
            reason: r.triage_reason ?? '',
            why: r.triage_why ?? null,
            releaseLabel: r.triage_label ?? null,
            at: iso(r.triaged_at) as string,
          }
        : null,
    createdAt: iso(r.created_at) as string,
    updatedAt: iso(r.updated_at) as string,
  };
}

/** Reading needs project membership; writing needs the organization Owner or an Admin (the people who start an intake). */
async function assertManager(db: Queryable, user: AuthSession['user'], orgId: string): Promise<void> {
  if (!isOrgManager({ orgRole: await orgRoleOf(db, user.id, orgId) }))
    throw forbidden('only the organization Owner and Admins can change the backlog');
}

/**
 * Who changes the backlog through the person-facing commands: a person (organization Owner or Admin), or a public API
 * key acting as its operator user (an organization Member) with the `backlog:write` scope.
 */
export type BacklogWriter =
  | { kind: 'user'; user: AuthSession['user'] }
  | { kind: 'api_key'; operator: AuthSession['user']; keyId: string };

const writerUser = (w: BacklogWriter): AuthSession['user'] => (w.kind === 'user' ? w.user : w.operator);

/**
 * People need the Owner or Admin role. A key writer is re-checked from the stored rows, never from the caller: the user
 * is the key's own operator, the key is active, of this organization and holds `backlog:write`.
 */
export async function assertWriter(db: Queryable, w: BacklogWriter, orgId: string): Promise<void> {
  if (w.kind === 'user') return assertManager(db, w.user, orgId);
  const k = await one(
    db,
    `SELECT k.scopes FROM org_api_keys k JOIN users u ON u.id = k.operator_user_id
      WHERE k.id=$1 AND k.operator_user_id=$2 AND k.org_id=$3 AND u.kind='operator'
        AND k.revoked_at IS NULL AND k.expires_at > now()`,
    [w.keyId, w.operator.id, orgId],
  );
  if (!k || !effectiveScopes(k.scopes as ApiScope[]).has('backlog:write'))
    throw forbidden('only the organization Owner and Admins can change the backlog');
}

/** The one status guard: edit, flag, drop and send need an Open item. Done is set only by Send to BA. */
export function assertOpen(item: Row): void {
  if (item.status === 'done')
    throw conflict('backlog_not_open', `"${item.title}" already became ${item.card_ref ?? 'a card'}`);
  if (item.status === 'dropped') throw conflict('backlog_not_open', `"${item.title}" was dropped`);
}

/** The item, only when the user can see its project (404 otherwise: project A's items never show through project B). */
async function loadItem(
  db: Queryable,
  user: AuthSession['user'],
  itemId: string,
  lock = false,
): Promise<Row> {
  const item = await one(db, `${ITEM_SELECT} WHERE b.id = $1${lock ? ' FOR UPDATE OF b' : ''}`, [itemId]);
  if (!item) throw notFound('backlog item not found');
  try {
    await loadVisibleProject(db, user.id, item.project_id);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw notFound('backlog item not found');
    throw e;
  }
  return item;
}

export async function listBacklog(
  ctx: Ctx,
  user: AuthSession['user'],
  scope: { projectId: string } | { orgId: string },
  filter: BacklogFilter,
): Promise<{ items: BacklogItemDto[]; tags: string[] }> {
  let all: Row[];
  if ('projectId' in scope) {
    await loadVisibleProject(ctx.pool, user.id, scope.projectId);
    all = await rows(ctx.pool, `${ITEM_SELECT} WHERE b.project_id = $1`, [scope.projectId]);
  } else {
    const visible = await visibleProjectIds(ctx.pool, user.id);
    all = await rows(ctx.pool, `${ITEM_SELECT} WHERE b.org_id = $1 AND b.project_id = ANY($2::uuid[])`, [
      scope.orgId,
      visible,
    ]);
  }
  const links = await linkedCardsOf(
    ctx.pool,
    all.map((r) => r.id as string),
  );
  const dtos = all.map((r) => backlogItemDto(r, links.get(r.id) ?? []));
  const tags = [...new Set(dtos.flatMap((i) => i.tags))].sort();
  return { items: filterBacklog(dtos, filter), tags };
}

export async function getBacklogItem(
  ctx: Ctx,
  user: AuthSession['user'],
  itemId: string,
): Promise<BacklogItemDto> {
  return itemDto(ctx.pool, await loadItem(ctx.pool, user, itemId));
}

/** The cards linked to each item (cards that will close it), in card number order. */
export async function linkedCardsOf(
  db: Queryable,
  itemIds: string[],
): Promise<Map<string, BacklogLinkedCard[]>> {
  const out = new Map<string, BacklogLinkedCard[]>();
  if (!itemIds.length) return out;
  const found = await rows(
    db,
    `SELECT l.item_id, c.id, c.ref, c.title, c.status FROM backlog_item_cards l JOIN cards c ON c.id = l.card_id
      WHERE l.item_id = ANY($1::uuid[]) ORDER BY c.number`,
    [itemIds],
  );
  for (const r of found) {
    const list = out.get(r.item_id) ?? [];
    list.push({ cardId: r.id, ref: r.ref, title: r.title, status: r.status });
    out.set(r.item_id, list);
  }
  return out;
}

/** One item with its linked cards. */
async function itemDto(db: Queryable, r: Row): Promise<BacklogItemDto> {
  return backlogItemDto(r, (await linkedCardsOf(db, [r.id])).get(r.id) ?? []);
}

export type BacklogActor =
  | { kind: 'owner'; user: AuthSession['user']; cardId?: string; cardRef?: string; outside?: OutsideMark }
  | {
      kind: 'agent';
      agentId: string;
      agentName: string;
      shiftId: string;
      cardId?: string;
      cardRef?: string;
    };

/** Appends `BacklogItemAdded` in `tx`. Creates no card, no desk item and wakes nothing (R2). */
export async function addBacklogItemIn(
  ctx: Ctx,
  tx: Tx,
  by: BacklogActor,
  projectId: string,
  req: CreateBacklogItemRequest,
): Promise<BacklogItemDto> {
  const project = await one(tx, 'SELECT * FROM projects WHERE id=$1', [projectId]);
  if (!project) throw notFound('project not found');
  if (project.status !== 'active') throw conflict('project_archived', 'project is archived');
  const itemId = randomUUID();
  const source =
    by.kind === 'owner'
      ? ({
          kind: 'owner',
          userId: by.user.id,
          ...(by.cardId ? { cardId: by.cardId } : {}),
          ...(by.cardRef ? { cardRef: by.cardRef } : {}),
        } as const)
      : ({
          kind: 'agent',
          agentId: by.agentId,
          agentName: by.agentName,
          shiftId: by.shiftId,
          ...(by.cardId ? { cardId: by.cardId } : {}),
          ...(by.cardRef ? { cardRef: by.cardRef } : {}),
        } as const);
  await ctx.store.append(
    [
      {
        streamId: streamId.backlog(itemId),
        event: {
          type: 'BacklogItemAdded',
          payload: {
            itemId,
            projectId,
            title: req.title,
            description: req.description,
            priority: req.priority,
            tags: req.tags,
            flagged: req.flagged,
            source,
            ...(by.kind === 'owner' && by.outside ? { outside: by.outside } : {}),
          },
        },
        actor: by.kind === 'owner' ? userActor(by.user.id) : { kind: 'agent', id: by.agentId },
        scope: projectScope(project.org_id, projectId),
      },
    ],
    { tx },
  );
  return backlogItemDto((await one(tx, `${ITEM_SELECT} WHERE b.id=$1`, [itemId])) as Row);
}

export async function addBacklogItem(
  ctx: Ctx,
  user: AuthSession['user'],
  projectId: string,
  req: CreateBacklogItemRequest,
): Promise<BacklogItemDto> {
  return addBacklogItemAs(ctx, { kind: 'user', user }, projectId, req);
}

/** Add as a person or a key; the item's source is the acting user (for a key, its operator, named after the key). */
export async function addBacklogItemAs(
  ctx: Ctx,
  w: BacklogWriter,
  projectId: string,
  req: CreateBacklogItemRequest,
): Promise<BacklogItemDto> {
  const user = writerUser(w);
  const project = await loadVisibleProject(ctx.pool, user.id, projectId);
  await assertWriter(ctx.pool, w, project.org_id);
  const outside: OutsideMark | undefined =
    w.kind === 'api_key' ? { source: 'api_key', keyId: w.keyId } : undefined;
  return withAppendTx(ctx.pool, (tx) =>
    addBacklogItemIn(ctx, tx, { kind: 'owner', user, ...(outside ? { outside } : {}) }, projectId, req),
  );
}

export async function editBacklogItem(
  ctx: Ctx,
  user: AuthSession['user'],
  itemId: string,
  patch: PatchBacklogItemRequest,
  opts: EditOpts = {},
): Promise<BacklogItemDto> {
  return editBacklogItemAs(ctx, { kind: 'user', user }, itemId, patch, opts);
}

export interface EditOpts {
  /**
   * The edit is a person's edit in the app: text they replace entirely clears its key-written mark. Edits by the CEO or
   * any other path leave it unset, so key text cannot be laundered.
   */
  personReplaces?: boolean;
}

export async function editBacklogItemAs(
  ctx: Ctx,
  w: BacklogWriter,
  itemId: string,
  patch: PatchBacklogItemRequest,
  opts: EditOpts = {},
): Promise<BacklogItemDto> {
  const user = writerUser(w);
  return withAppendTx(ctx.pool, async (tx) => {
    const item = await loadItem(tx, user, itemId, true);
    await assertWriter(tx, w, item.org_id);
    assertOpen(item);
    const events: AppendInput[] = [];
    const scope = projectScope(item.org_id, item.project_id);
    const edit: Record<string, unknown> = {};
    if (patch.title !== undefined && patch.title !== item.title) edit.title = patch.title;
    if (patch.description !== undefined && patch.description !== item.description)
      edit.description = patch.description;
    if (patch.priority !== undefined && patch.priority !== item.priority) edit.priority = patch.priority;
    if (patch.tags !== undefined && patch.tags.join('\n') !== (item.tags as string[]).join('\n'))
      edit.tags = patch.tags;
    const keyText = w.kind === 'api_key' && (edit.title !== undefined || edit.description !== undefined);
    const cleared: ('title' | 'description')[] = [];
    if (w.kind === 'user' && opts.personReplaces)
      for (const f of ['title', 'description'] as const)
        if (
          edit[f] !== undefined &&
          item[f === 'title' ? 'outside_title' : 'outside_description'] &&
          keyTextReplaced(item[f] as string, edit[f] as string)
        )
          cleared.push(f);
    if (Object.keys(edit).length)
      events.push({
        streamId: streamId.backlog(itemId),
        event: {
          type: 'BacklogItemEdited',
          payload: {
            itemId,
            ...edit,
            ...(keyText && w.kind === 'api_key'
              ? { outside: { source: 'api_key' as const, keyId: w.keyId } }
              : {}),
            ...(cleared.length ? { outsideCleared: cleared } : {}),
          },
        },
        actor: userActor(user.id),
        scope,
      });
    if (patch.flagged !== undefined && patch.flagged !== item.flagged)
      events.push({
        streamId: streamId.backlog(itemId),
        event: { type: 'BacklogItemFlagged', payload: { itemId, flagged: patch.flagged } },
        actor: userActor(user.id),
        scope,
      });
    if (events.length) await ctx.store.append(events, { tx });
    return itemDto(tx, (await one(tx, `${ITEM_SELECT} WHERE b.id=$1`, [itemId])) as Row);
  });
}

/** Who drops an item: a manager (after `assertManager`), a key writer (after `assertWriter`), or a linked card that finished. */
export type DropBy =
  | { kind: 'user'; user: AuthSession['user']; outside?: OutsideMark }
  | { kind: 'card'; cardId: string; cardRef: string }
  /** Ada's triage verdict (the CEO agent acts through the owner principal; the event names her). */
  | { kind: 'ceo'; agentId: string; user: AuthSession['user'] };

/**
 * The one drop: an Open item gets `BacklogItemDropped`. A person passed `assertManager` first; a card drop is authorised
 * by the card finishing (system actor), and the event names the card.
 */
export async function dropBacklogItemIn(
  ctx: Ctx,
  tx: Tx,
  item: Row,
  by: DropBy,
  reason?: string,
): Promise<void> {
  assertOpen(item);
  const why = reason?.trim().slice(0, 500);
  await ctx.store.append(
    [
      {
        streamId: streamId.backlog(item.id),
        event: {
          type: 'BacklogItemDropped',
          payload: {
            itemId: item.id,
            ...(by.kind === 'card' ? { cardId: by.cardId, cardRef: by.cardRef } : {}),
            ...(why ? { reason: why } : {}),
            by: by.kind === 'user' ? 'owner' : by.kind,
            ...(by.kind === 'user' && by.outside ? { outside: by.outside } : {}),
          },
        },
        actor:
          by.kind === 'user'
            ? userActor(by.user.id)
            : by.kind === 'ceo'
              ? { kind: 'agent', id: by.agentId }
              : SYSTEM_ACTOR,
        scope: projectScope(item.org_id, item.project_id),
      },
    ],
    { tx },
  );
}

export async function dropBacklogItem(
  ctx: Ctx,
  user: AuthSession['user'],
  itemId: string,
  reason?: string,
  by?: { agentId: string },
): Promise<BacklogItemDto> {
  return dropBacklogItemAs(ctx, { kind: 'user', user }, itemId, { reason }, by);
}

export async function dropBacklogItemAs(
  ctx: Ctx,
  w: BacklogWriter,
  itemId: string,
  opts: { reason?: string | undefined } = {},
  by?: { agentId: string },
): Promise<BacklogItemDto> {
  const user = writerUser(w);
  return withAppendTx(ctx.pool, async (tx) => {
    const item = await loadItem(tx, user, itemId, true);
    await assertWriter(tx, w, item.org_id);
    await dropBacklogItemIn(
      ctx,
      tx,
      item,
      w.kind === 'api_key'
        ? { kind: 'user', user, outside: { source: 'api_key' as const, keyId: w.keyId } }
        : by
          ? { kind: 'ceo', agentId: by.agentId, user }
          : { kind: 'user', user },
      opts.reason,
    );
    return itemDto(tx, (await one(tx, `${ITEM_SELECT} WHERE b.id=$1`, [itemId])) as Row);
  });
}

/** The undo of Ada's drop: a dropped item is open again. */
export async function reopenBacklogItem(
  ctx: Ctx,
  user: AuthSession['user'],
  itemId: string,
  reason: string,
): Promise<BacklogItemDto> {
  return withAppendTx(ctx.pool, async (tx) => {
    const item = await loadItem(tx, user, itemId, true);
    await assertManager(tx, user, item.org_id);
    if (item.status !== 'dropped') throw conflict('backlog_not_dropped', `"${item.title}" is not dropped`);
    await ctx.store.append(
      [
        {
          streamId: streamId.backlog(itemId),
          event: { type: 'BacklogItemReopened', payload: { itemId, reason } },
          actor: userActor(user.id),
          scope: projectScope(item.org_id, item.project_id),
        },
      ],
      { tx },
    );
    return itemDto(tx, (await one(tx, `${ITEM_SELECT} WHERE b.id=$1`, [itemId])) as Row);
  });
}

export type UnlinkReason = 'removed' | 'card_cancelled' | 'card_split';
/** A card row (`id`, `ref`, `org_id`, `project_id` are used). */
type LinkCard = Row;

/**
 * Links open backlog items of the card's project to the card. Every id is checked first; on any problem (unknown, other
 * project, not open) nothing is written and one error names them all. Linking an already linked item does nothing.
 */
export async function linkBacklogItemsIn(
  ctx: Ctx,
  tx: Tx,
  card: LinkCard,
  itemIds: readonly string[] | undefined,
  actor: Actor,
): Promise<string[]> {
  const ids = [...new Set(itemIds ?? [])];
  if (!ids.length) return [];
  const found = await rows(
    tx,
    'SELECT id, project_id, status, title FROM backlog_items WHERE id = ANY($1::uuid[]) FOR UPDATE',
    [ids],
  );
  const byId = new Map(found.map((r) => [r.id as string, r]));
  const problems: string[] = [];
  for (const id of ids) {
    const r = byId.get(id);
    if (!r || r.project_id !== card.project_id) problems.push(`${id} (not a backlog item of this project)`);
    else if (r.status !== 'open')
      problems.push(`${id} "${r.title}" (${r.status === 'done' ? 'already became a card' : 'dropped'})`);
  }
  if (problems.length)
    throw unprocessable('backlog_link_invalid', `cannot link backlog items: ${problems.join('; ')}`);
  const linked = new Set(
    (
      await rows(
        tx,
        'SELECT item_id FROM backlog_item_cards WHERE card_id=$1 AND item_id = ANY($2::uuid[])',
        [card.id, ids],
      )
    ).map((r) => r.item_id as string),
  );
  const fresh = ids.filter((id) => !linked.has(id));
  if (fresh.length)
    await ctx.store.append(
      fresh.map((itemId) => ({
        streamId: streamId.backlog(itemId),
        event: {
          type: 'BacklogItemLinked' as const,
          payload: { itemId, cardId: card.id, cardRef: card.ref },
        },
        actor,
        scope: projectScope(card.org_id, card.project_id),
      })),
      { tx },
    );
  return ids;
}

/** Removes links between the card and these items; an item that is not linked to the card is a no-op. */
export async function unlinkBacklogItemsIn(
  ctx: Ctx,
  tx: Tx,
  card: LinkCard,
  itemIds: readonly string[] | undefined,
  reason: UnlinkReason,
  actor: Actor,
): Promise<string[]> {
  const ids = [...new Set(itemIds ?? [])];
  if (!ids.length) return [];
  const linked = (
    await rows(
      tx,
      'SELECT item_id FROM backlog_item_cards WHERE card_id=$1 AND item_id = ANY($2::uuid[]) ORDER BY item_id',
      [card.id, ids],
    )
  ).map((r) => r.item_id as string);
  if (linked.length)
    await ctx.store.append(
      linked.map((itemId) => ({
        streamId: streamId.backlog(itemId),
        event: {
          type: 'BacklogItemUnlinked' as const,
          payload: { itemId, cardId: card.id, cardRef: card.ref, reason },
        },
        actor,
        scope: projectScope(card.org_id, card.project_id),
      })),
      { tx },
    );
  return linked;
}

/** Split: the parent's links on a child. Open items only; a non-open item is skipped (never fails the split). */
export async function copyBacklogLinksIn(
  ctx: Ctx,
  tx: Tx,
  parent: LinkCard,
  child: LinkCard,
  actor: Actor,
): Promise<void> {
  const open = await rows(
    tx,
    `SELECT l.item_id FROM backlog_item_cards l JOIN backlog_items b ON b.id = l.item_id
      WHERE l.card_id=$1 AND b.status='open' AND b.project_id=$2 ORDER BY l.linked_at, l.item_id`,
    [parent.id, child.project_id],
  );
  if (open.length)
    await linkBacklogItemsIn(
      ctx,
      tx,
      child,
      open.map((r) => r.item_id as string),
      actor,
    );
}

/**
 * Send to BA: the CEO's intake path (a draft card and a `spec_card` task for the BA) and the item's `BacklogItemSent` in
 * one transaction, so the item is Done and linked only when the card exists. Any failure rolls both back.
 */
export async function sendBacklogItem(
  ctx: Ctx,
  user: AuthSession['user'],
  itemId: string,
): Promise<{ item: BacklogItemDto; result: BacklogSendResult }> {
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const row = await loadItem(tx, user, itemId, true);
    await assertManager(tx, user, row.org_id);
    assertOpen(row);
    const project = await one(tx, 'SELECT status FROM projects WHERE id=$1', [row.project_id]);
    if (project?.status !== 'active') throw conflict('project_archived', 'project is archived');
    if (!(await hasActiveBa(tx, row.org_id)))
      throw conflict('no_ba', 'Hire a business analyst (BA) first: Send to BA needs one.');
    const dto = backlogItemDto(row);
    // Key-written text reaches the card marked: the whole context (it holds the title when there is no description).
    const marked = Boolean(row.outside_title || row.outside_description);
    const r = await baIntakeIn(ctx, tx, row.org_id, user, {
      projectId: row.project_id,
      title: row.title,
      text: backlogContextBlock(dto),
      priority: BACKLOG_CARD_PRIORITY[dto.priority],
      ...(marked
        ? {
            outside: {
              source: 'api_key' as const,
              ...(row.outside_key_id ? { keyId: row.outside_key_id as string } : {}),
              fields: ['context'],
              title: Boolean(row.outside_title),
            },
          }
        : {}),
    });
    const ref = r.ref ?? '';
    await ctx.store.append(
      [
        {
          streamId: streamId.backlog(itemId),
          event: { type: 'BacklogItemSent', payload: { itemId, cardId: r.cardId, cardRef: ref } },
          actor: userActor(user.id),
          scope: projectScope(row.org_id, row.project_id),
        },
      ],
      { tx },
    );
    const item = backlogItemDto((await one(tx, `${ITEM_SELECT} WHERE b.id=$1`, [itemId])) as Row);
    const result: BacklogSendResult = {
      itemId,
      title: row.title,
      ok: true,
      cardRef: ref,
      cardId: r.cardId,
      ...(r.next && !r.next.queued ? { note: `${ref}: ${r.next.text}` } : {}),
    };
    return { item, result };
  });
  ctx.services.dispatcher.trigger();
  return out;
}

/** Bulk: one transaction per item, so a failed item leaves the others alone. Results come back in input order. */
export async function sendBacklogItems(
  ctx: Ctx,
  user: AuthSession['user'],
  itemIds: string[],
): Promise<BacklogSendResult[]> {
  const ids = [...new Set(itemIds)].slice(0, BACKLOG_SEND_MAX);
  const results: BacklogSendResult[] = [];
  for (const id of ids) {
    try {
      results.push((await sendBacklogItem(ctx, user, id)).result);
    } catch (err) {
      // A 404 means the item is missing or not visible to this user: never read its title then.
      const hidden = err instanceof HttpError && err.status === 404;
      const title = hidden
        ? id
        : ((await one(ctx.pool, 'SELECT title FROM backlog_items WHERE id=$1', [id]))?.title ?? id);
      results.push({
        itemId: id,
        title,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof HttpError ? { code: err.code } : {}),
      });
    }
  }
  return results;
}

/**
 * `aom backlog suggest`: an agent adds a follow-up it found. The agent, the card and its ref come from the shift row,
 * never from the params. It only adds: no card, no desk item, no dispatcher trigger (R2, R8).
 */
export async function addBacklogSuggestionRpc(
  ctx: Ctx,
  shift: Record<string, any>,
  rawParams: unknown,
): Promise<[boolean, unknown?, string?]> {
  const parsed = BacklogSuggestParams.safeParse(rawParams ?? {});
  if (!parsed.success)
    return [
      false,
      undefined,
      `agents can only add suggestions (title, description, priority, tags, project): ${parsed.error.issues
        .map((i) => `${i.path.join('.') || 'params'}: ${i.message}`)
        .join('; ')}`,
    ];
  const p = parsed.data;
  let cardId = shift.card_id as string | null;
  if (!cardId && shift.desk_item_id)
    cardId = ((await one(ctx.pool, 'SELECT card_id FROM desk_items WHERE id=$1', [shift.desk_item_id]))
      ?.card_id ?? null) as string | null;
  if (!cardId)
    return [
      false,
      undefined,
      'a suggestion is recorded against the card you are working on; this conversation has no card',
    ];
  const card = (await one(ctx.pool, 'SELECT id, ref, org_id, project_id FROM cards WHERE id=$1', [
    cardId,
  ])) as Row | null;
  if (!card) return [false, undefined, 'the card you are working on no longer exists'];
  const agent = await one(ctx.pool, 'SELECT id, name FROM agents WHERE id=$1', [shift.agent_id]);
  if (!agent) return [false, undefined, 'unknown agent'];
  let projectId = card.project_id as string;
  if (p.project) {
    const other = await one(
      ctx.pool,
      `SELECT id FROM projects WHERE org_id=$1 AND key=$2 AND kind='project' AND status='active'`,
      [card.org_id, p.project.toUpperCase()],
    );
    if (!other) return [false, undefined, `unknown project ${p.project.toUpperCase()}`];
    projectId = other.id as string;
  }
  const out = await withAppendTx(ctx.pool, async (tx) => {
    const dup = await one(
      tx,
      `SELECT card_ref FROM backlog_items WHERE project_id=$1 AND status='open' AND lower(title)=lower($2)`,
      [projectId, p.title],
    );
    if (dup) return { added: false as const };
    const used = await one(tx, 'SELECT count(*)::int AS n FROM backlog_items WHERE source_shift_id=$1', [
      shift.id,
    ]);
    if ((used?.n ?? 0) >= BACKLOG_SUGGEST_PER_SHIFT) return { limit: true as const };
    const item = await addBacklogItemIn(
      ctx,
      tx,
      {
        kind: 'agent',
        agentId: agent.id as string,
        agentName: agent.name as string,
        shiftId: shift.id as string,
        cardId,
        cardRef: card.ref as string,
      },
      projectId,
      CreateBacklogItemRequest.parse({
        title: p.title,
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.priority ? { priority: p.priority } : {}),
        ...(p.tags ? { tags: p.tags } : {}),
      }),
    );
    return { added: true as const, item };
  });
  if ('limit' in out)
    return [
      false,
      undefined,
      `at most ${BACKLOG_SUGGEST_PER_SHIFT} suggestions per shift: mention the rest in your handoff`,
    ];
  if (!out.added)
    return [
      true,
      { added: false, message: 'Already on the backlog. The owner decides; continue your work.' },
    ];
  return [
    true,
    {
      added: true,
      itemId: out.item.id,
      message: `Added to the ${out.item.projectKey} backlog as a suggestion. The owner decides; continue your work.`,
    },
  ];
}
